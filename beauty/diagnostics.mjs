import { describe } from './detector.mjs';

export const version = 'beauty-spike v2';

export function createDiagnostics(video) {
  const created = performance.now();
  const fallbacks = new Set();
  const recent = [];
  const d = {
    mode:video.requestVideoFrameCallback ? 'rVFC' : 'rAF',
    callbacks:0, frames:0, detections:0, skips:0, mediaTime:'尚無',
    delegate:'載入中', thread:'載入中', size:'尚無', average:0, drawMs:0, stride:1,
    lost:false, lastError:'無', lastDraw:0,
    error(error) { d.lastError = describe(error); },
    notify({ error, fallback, delegate, lost }) {
      if (error) d.lastError = error;
      if (fallback) fallbacks.add(fallback);
      if (delegate) d.delegate = delegate;
      if (lost) d.lost = true;
    },
    sample(ms) {
      recent.push(ms);
      if (recent.length > 6) recent.shift();
      d.average = recent.reduce((sum,t) => sum+t, 0) / recent.length;
      d.stride = d.average > 90 ? 4 : d.average > 45 ? 3 : d.average > 22 ? 2 : 1;
    },
    summary() {
      const age = ((performance.now()-(d.lastDraw || created))/1000).toFixed(1)+'s';
      return [d.mode, d.delegate, '畫 '+d.frames, '推 '+d.detections, '×'+d.stride,
        (d.lastDraw ? '距上格 ' : '等待 ')+age, fallbacks.size ? '備援' : '', d.lastError !== '無' ? '⚠' : ''].filter(Boolean).join(' · ');
    },
    fields() {
      return {
        '測試頁版本':version, '迴圈模式':d.mode, 'rVFC 回呼數':d.callbacks,
        '繪製格數':d.frames, '推論次數':d.detections, '重複略過數':d.skips,
        '最後 mediaTime':d.mediaTime, 'video.readyState':video.readyState, 'video.paused':video.paused,
        'videoWidth×videoHeight':video.videoWidth+'×'+video.videoHeight,
        '推論 delegate':d.delegate, '推論執行緒':d.thread, '推論尺寸':d.size,
        '推論平均 (ms)':d.average.toFixed(2), '繪製平均 (ms)':(d.drawMs/Math.max(1,d.frames)).toFixed(2),
        '降頻倍率':d.stride, fallback:[...fallbacks].join('、') || '否',
        'WebGL context 遺失':d.lost ? '是' : '否', '最後錯誤':d.lastError, userAgent:navigator.userAgent,
      };
    },
  };
  return d;
}
