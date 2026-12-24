import { createTracker, drawPoints } from './landmarks.mjs';
import { createRenderer } from './shaders.mjs';
import { loadInference } from './inference.mjs';
import { openCameraStream } from '../media.mjs';

function needsFace(s) {
  if (s.compare) return false;
  return s.showPoints || s.smooth || s.brow || s.cheek || s.folds || s.forehead || s.chin || s.match || (s.split
    ? s.left.size || s.right.size || s.left.open || s.right.open : s.eye);
}

export function createPipeline({ video, canvas, overlay, settings, diagnostics:d, eyeStore, onReady, onFrame, onInference, onError }) {
  let stream, renderer, model, videoId, frameId, watchdog, stopped = false, lost = false;
  let borrowed = false, loading;
  const track = createTracker(eyeStore);
  let fresh = false;
  let lastFrame, lastTime = -1, lastDetection = -Infinity, busy = false, failed = false, latest;
  let graceUntil = 0, generation = 0, overlayPoints;
  async function infer() {
    busy = true;
    const session = generation, combo = model.combo;
    lastDetection = d.frames;
    const start = performance.now();
    lastTime = Math.max(Math.round(start), lastTime+1);
    d.detections++;
    try {
      const result = await model.detect(video, lastTime, settings.test);
      if (stopped || lost || document.hidden || session !== generation) return;
      d.size = model.size;
      const ms = performance.now()-start;
      d.sample(ms);
      onInference?.(start, ms);
      // Don't count errors that already caused a delegate switch, or stale work.
      if (!needsFace(settings) || combo !== model.combo) {
        d.emptyStreak = 0;
        return;
      }
      // 僅供測試覆寫某個推論組合的回傳值；仍實際載入並執行該組合。
      latest = settings.detectOverride ? settings.detectOverride(combo) :
        settings.override ? settings.override() : result;
      d.result(latest);
      fresh = true;
      // A working detector can lose sight of the user without being broken.
      // Ignore empty frames captured while the camera was resuming.
      if (latest?.length) d.emptyStreak = 0;
      else if (start >= graceUntil) d.emptyStreak++;
      if (!d.hasFound && d.emptyStreak === 30 && combo !== '主執行緒+CPU') {
        d.emptyStreak = 0;
        await model.next();
      }
    } catch (error) {
      if (stopped) return;
      d.error(error);
      latest = null;
      failed = true; // Keep rendering the camera. Toggle effects off to retry.
    } finally { busy = false; }
  }

  function draw() {
    if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
    const start = performance.now();
    const enabled = model && needsFace(settings);
    if (!enabled) {
      if (lastDetection !== -Infinity) generation++;
      d.emptyStreak = 0;
      latest = null;
      failed = false;
      lastDetection = -Infinity;
    }
    // 僅供測試注入合成座標。正常預覽直接使用最近完成的一次推論。
    const raw = enabled && settings.override ? settings.override() : latest;
    // A single detection can be reused across many draws. Count it just once.
    const face = model && track(raw, video.videoWidth, video.videoHeight, settings, start, fresh);
    fresh = false;
    d.calibration = track.calibration;
    const active = face && (face.smooth || face.cheek || face.folds || face.forehead || face.chin ||
      face.left.size !== 1 || face.right.size !== 1 ||
      face.left.open !== 1 || face.right.open !== 1 || face.left.upper || face.right.upper);
    // Brows alone need only the original camera image under the strips.
    renderer.draw(video, active ? face : null, face?.brows, settings.brow);
    d.hasFace = !!face;
    d.effects = active || face?.brows ? face : null;
    if (face) d.right = face.right;
    const visiblePoints = settings.showPoints ? face?.points : undefined;
    if (visiblePoints !== overlayPoints) {
      drawPoints(overlay, visiblePoints, canvas.width, canvas.height);
      overlayPoints = visiblePoints;
    }
    const end = performance.now();
    d.drawMs += end-start;
    d.lastDraw = end;
    d.frames++;
    onFrame(start, end, !!raw?.length, enabled);
    if (enabled && !busy && !failed && d.frames-lastDetection >= d.stride) void infer();
  }
  function paused() { return stopped || lost || document.hidden; }
  function tick() {
    try { draw(); }
    catch (error) { d.error(error); }
  }
  function animationFrame() {
    if (paused() || d.mode !== 'rAF') return;
    frameId = requestAnimationFrame(animationFrame);
    const frame = video.getVideoPlaybackQuality?.().totalVideoFrames || video.currentTime;
    if (frame === lastFrame && performance.now()-d.lastDraw < 100) {
      d.skips++;
      return;
    }
    lastFrame = frame;
    tick();
  }
  // Keep one rVFC request outstanding even while rAF drives the preview.
  // A timed-out request can be dropped entirely by the browser, so renew it.
  let requestVersion = 0;
  function watch() {
    const version = ++requestVersion;
    const monitor = performance.now() >= graceUntil;
    watchdog = setTimeout(() => {
      if (paused() || version !== requestVersion) return;
      if (videoId != null) video.cancelVideoFrameCallback?.(videoId);
      videoId = undefined;
      if (monitor && d.mode === 'rVFC') {
        d.mode = 'rAF';
        d.notify({ fallback:'rVFC → rAF' });
        frameId = requestAnimationFrame(animationFrame);
      }
      watch();
    }, 500);
    try {
      videoId = video.requestVideoFrameCallback((now, metadata) => {
        if (version === requestVersion && !paused()) videoFrame(metadata);
      });
    } catch (error) { d.error(error); }
  }
  function videoFrame(metadata) {
    clearTimeout(watchdog);
    if (d.mode === 'rAF') {
      cancelAnimationFrame(frameId);
      frameId = undefined;
      d.mode = 'rVFC';
      d.notify({ fallback:'rAF → rVFC' });
    }
    d.callbacks++;
    d.mediaTime = metadata?.mediaTime ?? '未提供';
    // A live camera can deliver new images with a constant mediaTime.
    watch();
    tick();
  }
  function cancelLoop() {
    requestVersion++;
    clearTimeout(watchdog);
    if (videoId != null) video.cancelVideoFrameCallback?.(videoId);
    if (frameId != null) cancelAnimationFrame(frameId);
    videoId = frameId = undefined;
  }
  function startLoop() {
    if (paused()) return;
    if (video.requestVideoFrameCallback) watch();
    if (d.mode === 'rAF') frameId = requestAnimationFrame(animationFrame);
  }
  function visibilityChanged() {
    cancelLoop();
    generation++; // Discard any inference still in flight, preserving the streak.
    latest = null;
    if (document.hidden) return;
    graceUntil = performance.now()+1000;
    startLoop();
  }
  function contextLost(event) {
    // Keep the diagnostic timer alive without counting draws to a lost context.
    lost = true;
    cancelLoop();
    d.notify({ lost:true, error:'WebGLContextLost: ' + (event.statusMessage || '預覽畫布失去連線') });
    onError('WebGL2 已中斷，請複製診斷後重新整理。');
  }
  function cameraEnded() { onError('相機已中斷，請重新開啟。'); }
  function watchCamera() {
    document.addEventListener('visibilitychange', visibilityChanged);
    startLoop();
  }
  function close() {
    stopped = true;
    loading?.abort();
    cancelLoop();
    document.removeEventListener('visibilitychange', visibilityChanged);
    canvas.removeEventListener('webglcontextlost', contextLost);
    if (overlay) overlay.hidden = true;
    stream?.getVideoTracks()[0]?.removeEventListener('ended', cameraEnded);
    if (!borrowed) {
      stream?.getTracks().forEach(t => t.stop());
      video.srcObject = null;
    }
    model?.close();
    renderer?.close();
  }
  function initRenderer() {
    try {
      const gl = canvas.getContext('webgl2', { alpha:false, antialias:false, depth:false });
      if (!gl) throw Error('WebGL2 context unavailable');
      d.highp = gl.getShaderPrecisionFormat(gl.FRAGMENT_SHADER, gl.HIGH_FLOAT)?.precision;
      renderer = createRenderer(gl,d);
      canvas.addEventListener('webglcontextlost', contextLost);
    } catch (error) {
      d.error(error);
      throw Error('無法使用 WebGL2，請確認瀏覽器支援硬體加速。');
    }
  }
  async function openCamera() {
    try {
      const input = await openCameraStream();
      stream = input.stream;
      if (stopped) return close();
      video.srcObject = stream;
      video.muted = true;
      onReady();
      await video.play();
      return input;
    } catch (error) {
      d.error(error);
      throw Error(error.name === 'NotAllowedError'
        ? '請在瀏覽器設定中允許使用相機與麥克風，再試一次。'
        : '無法開啟相機或麥克風，請確認裝置可用。');
    }
  }
  // The prompter owns its live camera. Only the standalone test page opens one here.
  async function start(input) {
    borrowed = !!input;
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      throw Error('相機需要安全連線，請用 Safari 開啟 HTTPS 網址。');
    }
    if (!canvas.captureStream) throw Error('瀏覽器不支援畫布錄影（captureStream），請更新 Safari。');
    if (!window.MediaRecorder) throw Error('瀏覽器不支援錄影（MediaRecorder），請更新 Safari。');
    initRenderer();
    if (borrowed) stream = input.stream;
    else input = await openCamera();
    if (stopped || lost) return;
    d.microphone = input.microphone;
    if (input.fallback) d.notify({ fallback:input.fallback });
    stream.getVideoTracks()[0].addEventListener('ended', cameraEnded);
    if (d.mode === 'rAF') d.notify({ fallback:'無 rVFC，使用 rAF' });
    if (borrowed) loading = new AbortController();
    else watchCamera();
    try { model = await loadInference(d.notify, loading?.signal); }
    catch (error) {
      if (stopped) return;
      d.error(error);
      throw Error('臉部模型載入失敗，請確認模型和 WebAssembly 檔案可用，重新整理後再試。');
    } finally { loading = null; }
    if (stopped) return model.close();
    if (borrowed && !lost) {
      // The raw video remains visible during loading. Validate the first draw before switching.
      draw();
      watchCamera();
    }
  }
  return {
    start, close,
    recalibrate() {
      if (settings.match) track.recalibrate(settings.side);
    },
    get model() { return model; },
    get camera() { return stream.getVideoTracks()[0].getSettings(); },
    capture() {
      // iOS 18.7 Safari dropped frames with an explicit rate. In 8 s with 240
      // draws and start(1000), captureStream(30) gave 230 samples vs 241 without a rate.
      const [image] = canvas.captureStream().getVideoTracks();
      return new MediaStream([image, ...stream.getAudioTracks()]);
    },
  };
}
