import { createDetector, describe } from './detector.mjs';

// Only one request can be in flight. Never queue stale video frames.
async function createWorker(bytes, notify) {
  const worker = new Worker(new URL('./worker.mjs', import.meta.url));
  let pending;
  worker.onmessage = ({ data }) => {
    if (data.status) return notify(data.status);
    if (data.error) pending.reject(Object.assign(Error(data.error.message), data.error));
    else pending.resolve(data);
  };
  worker.onerror = event => {
    event.preventDefault();
    const error = event.error || Error(event.message || '推論 Worker 中斷');
    notify({ error:describe(error) });
    pending.reject(error);
  };
  function request(data, transfer = []) {
    return new Promise((resolve, reject) => {
      pending = { resolve, reject };
      worker.postMessage(data, transfer);
    });
  }
  const timeout = setTimeout(() => pending.reject(Error('推論 Worker 載入逾時')), 15000);
  try {
    const { delegate } = await request({ bytes });
    return {
      delegate,
      async detect(canvas, stamp, test) {
        const image = canvas.transferToImageBitmap();
        return (await request({ image, stamp, test }, [image])).points;
      },
      close() { worker.terminate(); },
    };
  } catch (error) {
    worker.terminate();
    throw error;
  } finally { clearTimeout(timeout); }
}

export async function loadInference(notify) {
  const start = performance.now();
  const response = await fetch(new URL('../vendor/mediapipe/face_landmarker.task', import.meta.url));
  if (!response.ok) throw Error('模型載入失敗 HTTP ' + response.status);
  const bytes = new Uint8Array(await response.arrayBuffer());
  let canvas, detector;
  if (self.Worker && self.OffscreenCanvas?.prototype.transferToImageBitmap) {
    try {
      canvas = new OffscreenCanvas(1,1);
      detector = await createWorker(bytes, notify);
    } catch (error) {
      notify({ error:describe(error), fallback:'Worker → 主執行緒' });
    }
  }
  const thread = detector ? 'Worker' : '主執行緒';
  if (!detector) {
    canvas = document.createElement('canvas');
    detector = await createDetector(bytes, notify);
  }
  const ctx = canvas.getContext('2d', { alpha:false });
  return {
    thread, delegate:detector.delegate, loadMs:performance.now()-start,
    close:detector.close,
    get size() { return canvas.width + '×' + canvas.height; },
    async detect(video, stamp, test) {
      const scale = Math.min(1, 480 / Math.max(video.videoWidth, video.videoHeight));
      const w = Math.round(video.videoWidth * scale), h = Math.round(video.videoHeight * scale);
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      ctx.drawImage(video, 0, 0, w, h);
      if (thread !== 'Worker') await new Promise(resolve => setTimeout(resolve, 0));
      return detector.detect(canvas, stamp, test);
    },
  };
}
