import { createDetector, describe } from './detector.mjs';

// Only one request can be in flight. Never queue stale video frames.
async function createWorker(bytes, notify, initialDelegate, signal) {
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
  const cancel = () => pending.reject(signal.reason);
  signal?.addEventListener('abort', cancel);
  try {
    const { delegate } = await request({ bytes, delegate:initialDelegate });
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
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', cancel);
  }
}

export async function loadInference(notify, signal) {
  const start = performance.now();
  const response = await fetch(new URL('../vendor/mediapipe/face_landmarker.task', import.meta.url), { signal });
  if (!response.ok) throw Error('模型載入失敗 HTTP ' + response.status);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (signal?.aborted) throw signal.reason;
  let canvas, ctx, detector, thread, delegate, closed = false;
  function status(change) {
    if (change.delegate) delegate = change.delegate;
    notify(change);
  }
  async function select(useWorker, requested) {
    let next;
    if (useWorker) {
      try {
        canvas = new OffscreenCanvas(1,1);
        next = await createWorker(bytes, status, requested, signal);
      } catch (error) {
        if (signal?.aborted) throw error;
        if (closed) return;
        notify({ error:describe(error), fallback:'Worker+'+requested+' → 主執行緒+CPU（載入失敗）' });
        requested = 'CPU';
      }
    }
    thread = next ? 'Worker' : '主執行緒';
    if (!next) {
      canvas = document.createElement('canvas');
      next = await createDetector(bytes, status, requested);
    }
    if (closed) return next.close();
    detector = next;
    delegate = next.delegate;
    ctx = canvas.getContext('2d', { alpha:false });
    notify({ thread, delegate });
  }
  await select(!!(self.Worker && self.OffscreenCanvas?.prototype.transferToImageBitmap), 'GPU');
  return {
    get combo() { return thread+'+'+delegate; },
    loadMs:performance.now()-start,
    close() { closed = true; detector.close(); },
    get size() { return canvas.width + '×' + canvas.height; },
    // Advance only, retaining the original bytes and never restarting the chain.
    async next() {
      if (this.combo === '主執行緒+CPU') return;
      const worker = this.combo === 'Worker+GPU';
      const target = worker ? 'Worker+CPU' : '主執行緒+CPU';
      notify({ fallback:this.combo+' → '+target+'（連續 30 次空結果）' });
      detector.close();
      await select(worker, 'CPU');
    },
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
