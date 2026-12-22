// Shared by the worker and the compatibility path without OffscreenCanvas.
export function describe(error) {
  return (error?.name || 'Error') + ': ' + (error?.message || String(error));
}

// tasks-vision 1.5.0 sends usage logs on close. Workers have their own fetch.
export function restrictFetch() {
  const localFetch = self.fetch.bind(self);
  self.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    if (url.origin !== location.origin) return Promise.reject(new TypeError('僅允許同源請求'));
    return localFetch(input, init);
  };
}

export async function createDetector(bytes, notify, initialDelegate = 'GPU') {
  const { FilesetResolver, FaceLandmarker } = await import('../vendor/mediapipe/vision_bundle.mjs');
  const files = await FilesetResolver.forVisionTasks(new URL('../vendor/mediapipe/wasm', import.meta.url).href);
  const inWorker = typeof document === 'undefined';
  let detector, delegate = initialDelegate;
  function create() {
    self.Module = {
      printErr(line) {
        if (line.startsWith('INFO:')) console.info(line);
        else console.error(line);
      },
    };
    const canvas = inWorker ? new OffscreenCanvas(1,1) : document.createElement('canvas');
    canvas.addEventListener('webglcontextlost', event => notify({
      lost:true, error:'WebGLContextLost: ' + (event.statusMessage || '推論畫布失去連線'),
    }));
    return FaceLandmarker.createFromOptions(files, {
      canvas, baseOptions:{ modelAssetBuffer:bytes.slice(), delegate },
      runningMode:'VIDEO', numFaces:1,
    });
  }
  function close() {
    try { detector?.close(); }
    catch (error) { notify({ error:describe(error) }); }
    detector = null;
  }
  async function fallback(error) {
    close();
    delegate = 'CPU';
    const thread = inWorker ? 'Worker' : '主執行緒';
    notify({ error:describe(error), fallback:thread+'+GPU → '+thread+'+CPU（推論錯誤）', delegate });
    detector = await create();
  }
  try { detector = await create(); }
  catch (error) {
    if (delegate === 'CPU') throw error;
    await fallback(error);
  }
  return {
    delegate, close,
    async detect(image, stamp, test) {
      try {
        // 僅供 spike 測試模擬同步推論卡住或拋錯，不在主執行緒忙等。
        if (test?.delay && inWorker) {
          const end = performance.now() + test.delay;
          while (performance.now() < end) { /* simulate blocking inference */ }
        }
        if (test?.error) throw Error(test.error);
        return detector.detectForVideo(image, stamp)?.faceLandmarks?.[0] ?? null;
      } catch (error) {
        if (delegate !== 'GPU') throw error;
        await fallback(error);
        return null;
      }
    },
  };
}
