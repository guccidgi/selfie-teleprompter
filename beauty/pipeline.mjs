import { createTracker, drawPoints } from './landmarks.mjs';
import { createRenderer } from './shaders.mjs';
import { loadInference } from './inference.mjs';

function needsFace(s) {
  if (s.compare) return false;
  return s.showPoints || s.smooth || s.match || (s.split
    ? s.left.size || s.right.size || s.left.open || s.right.open : s.eye);
}

export function createPipeline({ video, canvas, overlay, settings, diagnostics:d, onReady, onFrame, onInference, onError }) {
  let stream, renderer, model, videoId, frameId, watchdog, stopped = false, lost = false;
  const track = createTracker();
  let lastFrame, lastTime = -1, lastDetection = -Infinity, busy = false, failed = false, latest;
  let consecutiveEmpty = 0, generation = 0;
  async function infer() {
    busy = true;
    const session = generation, combo = model.combo;
    lastDetection = d.frames;
    const start = performance.now();
    lastTime = Math.max(Math.round(start), lastTime+1);
    d.detections++;
    try {
      const result = await model.detect(video, lastTime, settings.test);
      if (stopped) return;
      d.size = model.size;
      const ms = performance.now()-start;
      d.sample(ms);
      onInference(start, ms);
      // Don't count errors that already caused a delegate switch, or stale work.
      if (session !== generation || !needsFace(settings) || combo !== model.combo) {
        consecutiveEmpty = 0;
        return;
      }
      // 僅供測試覆寫某個推論組合的回傳值；仍實際載入並執行該組合。
      latest = settings.detectOverride ? settings.detectOverride(combo) :
        settings.override ? settings.override() : result;
      d.result(latest);
      consecutiveEmpty = latest?.length ? 0 : consecutiveEmpty+1;
      if (consecutiveEmpty === 30 && combo !== '主執行緒+CPU') {
        consecutiveEmpty = 0;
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
      consecutiveEmpty = 0;
      latest = null;
      failed = false;
      lastDetection = -Infinity;
    }
    // 僅供測試注入合成座標。正常預覽直接使用最近完成的一次推論。
    const raw = enabled && settings.override ? settings.override() : latest;
    const face = track(raw, video.videoWidth, video.videoHeight, settings);
    const active = face && (face.smooth || face.left.size !== 1 || face.right.size !== 1 ||
      face.left.open !== 1 || face.right.open !== 1);
    renderer.draw(video, active ? face : null);
    d.hasFace = !!face;
    d.effects = active ? face : null;
    if (face) d.right = face.right;
    if (settings.showPoints || !overlay.hidden) {
      drawPoints(overlay, settings.showPoints && face?.points, canvas.width, canvas.height);
    }
    const end = performance.now();
    d.drawMs += end-start;
    d.lastDraw = end;
    d.frames++;
    onFrame(start, end, !!raw?.length, enabled);
    if (enabled && !busy && !failed && d.frames-lastDetection >= d.stride) void infer();
  }
  function tick() {
    if (stopped || lost) return;
    try { draw(); }
    catch (error) { d.error(error); }
  }
  function animationFrame() {
    if (stopped || lost) return;
    frameId = requestAnimationFrame(animationFrame);
    const frame = video.getVideoPlaybackQuality?.().totalVideoFrames || video.currentTime;
    if (frame === lastFrame && performance.now()-d.lastDraw < 100) {
      d.skips++;
      return;
    }
    lastFrame = frame;
    tick();
  }
  function fallback() {
    if (stopped || d.mode === 'rAF') return;
    d.mode = 'rAF';
    d.notify({ fallback:'rVFC → rAF' });
    frameId = requestAnimationFrame(animationFrame);
    video.cancelVideoFrameCallback?.(videoId);
  }
  function watch() {
    clearTimeout(watchdog);
    watchdog = setTimeout(fallback, 500);
    try { videoId = video.requestVideoFrameCallback(videoFrame); }
    catch (error) { d.error(error); fallback(); }
  }
  function videoFrame(now, metadata) {
    if (stopped || lost || d.mode !== 'rVFC') return;
    d.callbacks++;
    d.mediaTime = metadata?.mediaTime ?? '未提供';
    // A live camera can deliver new images with a constant mediaTime.
    watch();
    tick();
  }
  function cancelLoop() {
    clearTimeout(watchdog);
    if (videoId != null) video.cancelVideoFrameCallback?.(videoId);
    if (frameId != null) cancelAnimationFrame(frameId);
  }
  function contextLost(event) {
    // Keep the diagnostic timer alive without counting draws to a lost context.
    lost = true;
    cancelLoop();
    d.notify({ lost:true, error:'WebGLContextLost: ' + (event.statusMessage || '預覽畫布失去連線') });
    onError('WebGL2 已中斷，請複製診斷後重新整理。');
  }
  function close() {
    stopped = true;
    cancelLoop();
    canvas.removeEventListener('webglcontextlost', contextLost);
    overlay.hidden = true;
    stream?.getTracks().forEach(t => t.stop());
    video.srcObject = null;
    model?.close();
    renderer?.close();
  }
  async function start() {
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      throw Error('相機需要安全連線，請用 Safari 開啟 HTTPS 網址。');
    }
    if (!canvas.captureStream) throw Error('瀏覽器不支援畫布錄影（captureStream），請更新 Safari。');
    if (!window.MediaRecorder) throw Error('瀏覽器不支援錄影（MediaRecorder），請更新 Safari。');
    try {
      const gl = canvas.getContext('webgl2', { alpha:false, antialias:false, depth:false });
      if (!gl) throw Error('WebGL2 context unavailable');
      d.highp = gl.getShaderPrecisionFormat(gl.FRAGMENT_SHADER, gl.HIGH_FLOAT)?.precision;
      renderer = createRenderer(gl);
      canvas.addEventListener('webglcontextlost', contextLost);
    } catch (error) {
      d.error(error);
      throw Error('無法使用 WebGL2，請確認瀏覽器支援硬體加速。');
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode:'user', width:{ ideal:1920 }, height:{ ideal:1080 }, frameRate:{ ideal:30 } },
        audio: true,
      });
      if (stopped) return close();
      video.srcObject = stream;
      video.muted = true;
      onReady();
      await video.play();
    } catch (error) {
      d.error(error);
      throw Error(error.name === 'NotAllowedError'
        ? '請在瀏覽器設定中允許使用相機與麥克風，再試一次。'
        : '無法開啟相機或麥克風，請確認裝置可用。');
    }
    if (stopped || lost) return;
    // Start camera preview immediately, even while the Wasm runtime initializes.
    stream.getVideoTracks()[0].onended = () => onError('相機已中斷，請重新開啟。');
    if (d.mode === 'rVFC') watch();
    else {
      d.notify({ fallback:'無 rVFC，使用 rAF' });
      frameId = requestAnimationFrame(animationFrame);
    }
    try { model = await loadInference(d.notify); }
    catch (error) {
      d.error(error);
      throw Error('臉部模型載入失敗，請確認模型和 WebAssembly 檔案可用，重新整理後再試。');
    }
    if (stopped) return model.close();
  }
  return {
    start, close,
    get model() { return model; },
    get camera() { return stream.getVideoTracks()[0].getSettings(); },
    capture() {
      const [image] = canvas.captureStream(30).getVideoTracks();
      return new MediaStream([image, ...stream.getAudioTracks()]);
    },
  };
}
