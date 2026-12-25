import { describe } from './detector.mjs';
import { eyeScales } from './landmarks.mjs';

export const version = 'beauty-spike v11';

export function createDiagnostics(video, settings = {}) {
  const created = performance.now();
  const fallbacks = [];
  const recent = [];
  const successfulCombos = new Set();
  const d = {
    mode:video.requestVideoFrameCallback ? 'rVFC' : 'rAF',
    callbacks:0, frames:0, detections:0, skips:0, mediaTime:'尚無',
    delegate:'載入中', thread:'載入中', size:'尚無', average:0, drawMs:0, stride:1,
    lost:false, lastError:'無', lastDraw:0,
    found:0, empty:0, emptyStreak:0, pointCount:0, right:null, effects:null, highp:null, hasFace:false,
    get combo() { return d.thread+'+'+d.delegate; },
    get hasFound() { return successfulCombos.has(d.combo); },
    path:'尚未繪製', maskSize:'尚未建立', maskUploads:0, gpuMs:null, recentDraw:0,
    result(points) {
      d.pointCount = points?.length || 0;
      if (d.pointCount) {
        d.found++;
        successfulCombos.add(d.combo);
      } else d.empty++;
    },
    error(error) { d.lastError = describe(error); },
    notify({ error, fallback, thread, delegate, lost }) {
      if (error) d.lastError = error;
      if (fallback) fallbacks.push(((performance.now()-created)/1000).toFixed(2)+'s '+fallback);
      if (thread) d.thread = thread;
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
      const brows = d.effects?.brows;
      return [d.mode+' '+d.delegate, d.hasFace ? '臉 有' : '臉 無', '繪 '+d.recentDraw.toFixed(1)+' ms',
        '畫'+d.frames+' 推'+d.detections+' ×'+d.stride,
        settings.brow && '眉毛 '+settings.brow,
        brows && '左 '+brows.left.toFixed(1)+' / 右 '+brows.right.toFixed(1)+' px',
        (d.lastDraw ? '距上格 ' : '等待 ')+age, fallbacks.length ? '備援' : '', d.lastError !== '無' ? '⚠' : ''].filter(Boolean).join(' · ');
    },
    renderFields() {
      return {
        '右眉長度 (px)':d.effects?.brows?.right.toFixed(1) ?? '尚無',
        '左眉長度 (px)':d.effects?.brows?.left.toFixed(1) ?? '尚無',
        '繪製路徑':d.path, '遮罩尺寸':d.maskSize, '遮罩上傳次數':d.maskUploads,
        'GPU 繪製時間 (ms)':d.gpuMs == null ? '未提供' : d.gpuMs.toFixed(2),
      };
    },
    eyeMatchLabel() {
      const c = d.calibration;
      if (!settings.match || c?.state !== 'locked' || c.side !== settings.side) return '';
      // Show the extra compensation on top of manual enlargement, independent
      // of the short blink ramp. Tiny slider increments can be below 1%.
      const base = eyeScales(settings,c.side);
      const applied = eyeScales(settings,c.side,c);
      const percent = scale => {
        const n = Math.round((scale-1)*100 + 1e-9);
        return !n && scale>1+1e-9 ? '<1%' : n+'%';
      };
      return '已校正：放大 '+percent(applied.size/base.size)+'、上眼皮提高 '+percent(applied.open);
    },
    eyeFields() {
      const c = settings.match && d.calibration?.side === settings.side && d.calibration;
      const locked = c?.state === 'locked';
      const last = c?.lastSample;
      const applied = locked && d.effects?.[c.side];
      const ratio = n => Number.isFinite(n) ? n.toFixed(3) : '—';
      return {
        '校正狀態':!settings.match ? '關' : locked ? '已校正' : c?.state === 'empty' ? '無有效樣本' : '校正中',
        '套用 size':ratio(applied?.size),
        '上眼瞼倍率':applied?.upper?.map(ratio).join(', ') ?? '—',
        '下眼瞼倍率':applied?.lower?.map(ratio).join(', ') ?? '—',
        '校正樣本數':c?.count ?? 0,
        '基準睜開比':ratio(c?.baseline),
        '兩眼寬度比（被補眼／基準眼）':ratio(last?.widthRatio),
        '半臉寬比（窄側／寬側）':ratio(last?.halfRatio),
        '被補眼睜開比':ratio(last?.targetOpen), '另一眼睜開比':ratio(last?.referenceOpen),
        '最近一筆是否接受':!last ? '—' : last.reason ? '否' : '是',
        '被拒原因':last?.reason || '—',
      };
    },
    fields() {
      const left = settings.split ? settings.left.size : settings.eye;
      const right = settings.split ? settings.right.size : settings.eye;
      return {
        '測試頁版本':version, ...d.microphone, '迴圈模式':d.mode, 'rVFC 回呼數':d.callbacks,
        '繪製格數':d.frames, '推論次數':d.detections, '重複略過數':d.skips,
        '最後 mediaTime':d.mediaTime, 'video.readyState':video.readyState, 'video.paused':video.paused,
        'videoWidth×videoHeight':video.videoWidth+'×'+video.videoHeight,
        '推論 delegate':d.delegate, '推論執行緒':d.thread, '推論尺寸':d.size,
        '推論組合':d.combo, 'fragment highp 精度':d.highp ?? '未提供',
        '此組合曾找到臉':d.hasFound ? '是' : '否', '連續空結果次數':d.emptyStreak,
        '找到臉次數':d.found, '空結果次數':d.empty, '最近一次特徵點數':d.pointCount,
        '右眼中心 (px)':d.right ? d.right.x.toFixed(1)+', '+d.right.y.toFixed(1) : '尚無',
        '右眼寬度 (px)':d.right ? d.right.width.toFixed(1) : '尚無',
        '美膚':settings.smooth, '大眼':left===right ? left : '左右分開', '眉毛':settings.brow ?? 0,
        '左眼強度':left, '右眼強度':right,
        '大小眼強度':settings.match ? (settings.matchStrength ?? 100) : 0,
        '大小眼':settings.match ? (settings.side === 'left' ? '補左眼' : '補右眼') : '關',
        ...d.eyeFields(),
        '蘋果肌':settings.cheek, '法令紋':settings.folds, '抬頭紋':settings.forehead, '下巴':settings.chin,
        '生效美膚':d.effects?.smooth ?? 0, activeEffects:!!d.effects,
        '左眼倍率':(d.effects?.left.size ?? 1).toFixed(3), '右眼倍率':(d.effects?.right.size ?? 1).toFixed(3),
        '左眼睜開倍率':(d.effects?.left.open ?? 1).toFixed(3), '右眼睜開倍率':(d.effects?.right.open ?? 1).toFixed(3),
        '推論平均 (ms)':d.average.toFixed(2), '繪製平均 (ms)':(d.drawMs/Math.max(1,d.frames)).toFixed(2),
        ...d.renderFields(),
        '降頻倍率':d.stride, fallback:fallbacks.join('、') || '否', 'fallback 紀錄':fallbacks.slice(),
        'WebGL context 遺失':d.lost ? '是' : '否', '最後錯誤':d.lastError, userAgent:navigator.userAgent,
      };
    },
  };
  return d;
}
