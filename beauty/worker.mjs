// Classic worker: the bundled Wasm loader uses importScripts on each initialization.
let detector;
self.onmessage = async ({ data }) => {
  const notify = status => self.postMessage({ status });
  try {
    if (data.bytes) {
      const { createDetector, restrictFetch } = await import('./detector.mjs');
      restrictFetch();
      detector = await createDetector(data.bytes, notify, data.delegate);
      self.postMessage({ delegate:detector.delegate });
    } else {
      const points = await detector.detect(data.image, data.stamp, data.test);
      self.postMessage({ points });
    }
  } catch (error) {
    self.postMessage({ error:{ name:error.name, message:error.message || String(error) } });
  } finally {
    data.image?.close();
  }
};
