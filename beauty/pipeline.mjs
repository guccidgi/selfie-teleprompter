import { createTracker } from './landmarks.mjs';
import { createRenderer } from './shaders.mjs';

async function loadDetector() {
  const started = performance.now();
  const { FilesetResolver, FaceLandmarker } = await import('../vendor/mediapipe/vision_bundle.mjs');
  const vendor = new URL('../vendor/mediapipe/', import.meta.url);
  const response = await fetch(new URL('face_landmarker.task', vendor));
  if (!response.ok) throw Error('模型載入失敗');
  const bytes = new Uint8Array(await response.arrayBuffer());
  const files = await FilesetResolver.forVisionTasks(new URL('wasm', vendor).href);
  function create(delegate) {
    // Emscripten writes TFLite INFO messages to stderr. Preserve real errors.
    window.Module = {
      printErr(line) {
        if (line.startsWith('INFO:')) console.info(line);
        else console.error(line);
      },
    };
    return FaceLandmarker.createFromOptions(files, {
      canvas: document.createElement('canvas'),
      baseOptions: { modelAssetBuffer: bytes.slice(), delegate },
      runningMode: 'VIDEO', numFaces: 1,
    });
  }
  let detector, delegate = 'GPU';
  async function fallback() {
    try { detector?.close(); } catch { /* GPU context may have been lost. */ }
    delegate = 'CPU';
    detector = await create(delegate);
  }
  try { detector = await create('GPU'); }
  catch { await fallback(); }
  const loadMs = performance.now() - started;
  return {
    get delegate() { return delegate; }, loadMs, fallback,
    detect(video, time) { return detector.detectForVideo(video, time).faceLandmarks[0]; },
    close() { detector.close(); },
  };
}

export function createPipeline({ video, canvas, settings, onFrame, onError }) {
  let stream, renderer, model, frameId, stopped = false;
  const track = createTracker();
  const useVideo = !!video.requestVideoFrameCallback;
  let lastFrame, lastTime = -1;
  function schedule() {
    if (stopped) return;
    frameId = useVideo ? video.requestVideoFrameCallback(processFrame) : requestAnimationFrame(processFrame);
  }
  async function processFrame(now, metadata) {
    if (stopped) return;
    try {
      const frame = metadata?.mediaTime ?? (video.getVideoPlaybackQuality?.().totalVideoFrames || video.currentTime);
      if (video.readyState < 2 || frame === lastFrame) return schedule();
      lastFrame = frame;
      const start = performance.now();
      const stamp = Math.max(Math.round(start), lastTime + 1);
      lastTime = stamp;
      let raw;
      try { raw = model.detect(video, stamp); }
      catch {
        if (model.delegate !== 'GPU') throw Error();
        await model.fallback();
        if (stopped) return model.close();
        return schedule();
      }
      const inferred = performance.now();
      // 僅供 spike 測試注入合成座標，實際推論仍逐格執行。
      if (settings.override) raw = settings.override();
      const face = track(raw, video.videoWidth, video.videoHeight, settings);
      renderer.draw(video, face);
      onFrame(start, inferred, performance.now(), !!raw?.length);
      schedule();
    } catch {
      if (!stopped) onError('臉部推論或 WebGL2 繪製失敗，請重新開啟相機。');
    }
  }
  function close() {
    stopped = true;
    if (useVideo) video.cancelVideoFrameCallback(frameId);
    else cancelAnimationFrame(frameId);
    stream?.getTracks().forEach(t => t.stop());
    video.srcObject = null;
    try { model?.close(); } catch {}
    renderer?.close();
    canvas.onwebglcontextlost = null;
  }
  async function start() {
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      throw Error('相機需要安全連線，請用 Safari 開啟 HTTPS 網址。');
    }
    if (!canvas.captureStream) throw Error('瀏覽器不支援畫布錄影（captureStream），請更新 Safari。');
    if (!window.MediaRecorder) throw Error('瀏覽器不支援錄影（MediaRecorder），請更新 Safari。');
    try {
      const gl = canvas.getContext('webgl2', { alpha:false, antialias:false, depth:false });
      if (!gl) throw Error();
      renderer = createRenderer(gl);
      canvas.onwebglcontextlost = () => onError('WebGL2 已中斷，請重新整理網頁。');
    } catch { throw Error('無法使用 WebGL2，請確認瀏覽器支援硬體加速。'); }
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode:'user', width:{ ideal:1920 }, height:{ ideal:1080 }, frameRate:{ ideal:30 } },
        audio: true,
      });
      if (stopped) return close();
      video.srcObject = stream;
      video.muted = true;
      await video.play();
    } catch (error) {
      throw Error(error.name === 'NotAllowedError'
        ? '請在瀏覽器設定中允許使用相機與麥克風，再試一次。'
        : '無法開啟相機或麥克風，請確認裝置可用。');
    }
    if (stopped) return;
    try { model = await loadDetector(); }
    catch { throw Error('臉部模型載入失敗，請確認模型和 WebAssembly 檔案可用，重新整理後再試。'); }
    if (stopped) return close();
    stream.getVideoTracks()[0].onended = () => onError('相機已中斷，請重新開啟。');
    schedule();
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
