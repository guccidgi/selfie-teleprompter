import { createPipeline } from './pipeline.mjs';
import { createDiagnostics } from './diagnostics.mjs';
import { restrictFetch } from './detector.mjs';

// Module initialization runs once, even across multiple takes.
restrictFetch();

// Persist only the fixed scales, natural opening and count, separately for each eye.
const eyeKey = 'tp.eyeMatch';
function readEyes() {
  const eyes = {};
  try {
    const data = JSON.parse(localStorage.getItem(eyeKey));
    for (const side of ['left','right']) {
      const value = data?.[side];
      if (Number.isInteger(value?.count) && value.count > 0 &&
          [value.size,value.open].every(n => Number.isFinite(n) && n >= 1 && n <= 1.4)) {
        eyes[side] = { size:value.size, open:value.open, count:value.count, baseline:value.baseline };
      }
    }
  } catch { /* Storage may be unavailable or corrupt. */ }
  return eyes;
}
const eyeStore = {
  load(side) { return readEyes()[side]; },
  save(side, fixed) {
    const eyes = readEyes();
    if (fixed) eyes[side] = fixed;
    else delete eyes[side];
    try { localStorage.setItem(eyeKey,JSON.stringify(eyes)); }
    catch { /* The running tracker still holds the calibration. */ }
  },
};

function calibrationMessage(c, now) {
  if (c?.state === 'measuring') return '看鏡頭 2 秒，正在量兩眼大小';
  if (c?.state === 'empty') return '未能校正，請正面看鏡頭再按「重新校正」';
  if (c?.finished != null && now-c.finished < 1600) return '已校正';
  return '';
}

export function createPreview({ video, settings, onFrame, eyeNotice, ...options }) {
  const diagnostics = createDiagnostics(video, settings);
  let missingSince;
  const pipeline = createPipeline({
    ...options, video, settings, diagnostics, eyeStore,
    onFrame(start, end, face, enabled) {
      if (!pipeline.model) return;
      const message = calibrationMessage(diagnostics.calibration,end);
      if (eyeNotice.textContent !== message) {
        eyeNotice.textContent = message;
        eyeNotice.hidden = !message;
      }
      if (!enabled || face) missingSince = undefined;
      else missingSince ??= start;
      onFrame(start, end, face, missingSince);
    },
  });
  return { pipeline, diagnostics };
}

export const diagnosticText = fields => Object.entries(fields).map(([k,v]) =>
  k + ': ' + (Array.isArray(v) ? JSON.stringify(v) : v)).join('\n');

export function bindCompare(button, change) {
  button.onpointerdown = event => {
    if (!event.isPrimary) return;
    button.setPointerCapture(event.pointerId);
    change(true);
  };
  button.onpointerup = button.onpointercancel = button.onlostpointercapture = button.onblur = () => change(false);
  button.oncontextmenu = event => event.preventDefault();
  button.onkeydown = e => { if (e.key === ' ' || e.key === 'Enter') change(true); };
  button.onkeyup = () => change(false);
}
