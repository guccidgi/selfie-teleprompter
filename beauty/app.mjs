import { createPipeline } from './pipeline.mjs';
import { EYES, ema, matchEyes, inverseEye } from './landmarks.mjs';
import { createDiagnostics, version } from './diagnostics.mjs';
import { restrictFetch } from './detector.mjs';

restrictFetch();

const $ = id => document.getElementById(id);
const seconds = Number(new URLSearchParams(location.search).get('seconds'));
const duration = Number.isInteger(seconds) && seconds >= 1 && seconds <= 60 ? seconds : 10;
$('duration').textContent = duration;
const candidates = [
  'video/mp4;codecs=avc1,mp4a', 'video/mp4;codecs=hvc1,mp4a', 'video/mp4',
  'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm',
];
const settings = { test:{} };
let diagnostics;
window.addEventListener('error', event => diagnostics?.error(event.error || Error(event.message)));
window.addEventListener('unhandledrejection', event => diagnostics?.error(event.reason));
// 僅供這張測試頁的自動化測試使用。傳入 null 可恢復模型輸出。
window.__beauty = {
  EYES, ema, matchEyes, inverseEye,
  setLandmarkOverride(fn) { settings.override = fn; },
  setDetectOverride(fn) { settings.detectOverride = fn; },
  setDetectDelay(ms) { settings.test.delay = ms; },
  setDetectError(message) { settings.test.error = message; },
  diagnostics() { return diagnostics.fields(); },
};

const sliders = {
  smooth:'美膚', eye:'眼睛大小', cheek:'蘋果肌', folds:'法令紋', forehead:'抬頭紋', chin:'下巴',
  'eye-left':'左眼大小', 'open-left':'左眼睜開程度',
  'eye-right':'右眼大小', 'open-right':'右眼睜開程度',
};
for (const [id,label] of Object.entries(sliders)) {
  const row = document.createElement('label');
  row.className = 'slider';
  const [kind, side] = id.split('-');
  const caption = side ? (kind === 'eye' ? '大小' : '睜開') : label;
  row.innerHTML = caption + '<input type="range" min="0" max="100" value="0" id="' + id + '"><output>0</output>';
  if (id === 'smooth') {
    const input = row.querySelector('input');
    const scale = document.createElement('span');
    scale.className = 'scale';
    input.replaceWith(scale);
    scale.append(input);
    scale.insertAdjacentHTML('beforeend','<small aria-hidden="true">自然</small>');
  }
  $(side ? 'controls-' + side : 'basic').append(row);
  $(id).setAttribute('aria-label', label);
  $(id).oninput = () => {
    row.querySelector('output').value = $(id).value;
    if (!side) row.style.setProperty('--level', $(id).value+'%');
    update();
  };
}
function update() {
  const match = $('eye-match').checked, split = !match && $('eye-split').checked;
  const pair = side => ({ size:$('eye-'+side).valueAsNumber, open:$('open-'+side).valueAsNumber });
  Object.assign(settings, {
    smooth:$('smooth').valueAsNumber, eye:$('eye').valueAsNumber, split, match,
    cheek:$('cheek').valueAsNumber, folds:$('folds').valueAsNumber,
    forehead:$('forehead').valueAsNumber, chin:$('chin').valueAsNumber,
    side:$('eye-match-side').value, left:pair('left'), right:pair('right'),
    showPoints:$('show-landmarks').checked,
  });
  $('eye').parentElement.hidden = split;
  $('eye-split').parentElement.hidden = match;
  $('separate').hidden = !split;
  $('side').hidden = !match;
}
for (const id of ['eye-split','eye-match','eye-match-side','show-landmarks']) $(id).onchange = update;
const panel = $('panel'), advanced = $('advanced'), wrap = $('panel-wrap');
function updateScrollHint() {
  const more = panel.scrollHeight - panel.clientHeight - panel.scrollTop > 1;
  $('scroll-hint').hidden = wrap.hidden || !more;
}
panel.addEventListener('scroll', updateScrollHint, {passive:true});
const panelObserver = new ResizeObserver(updateScrollHint);
for (const section of [panel, $('basic'), advanced]) panelObserver.observe(section);
advanced.ontoggle = () => {
  if (advanced.open) advanced.querySelector('.switches').scrollIntoView({block:'nearest'});
  else panel.scrollTop = 0;
  updateScrollHint();
};
$('eye-split').addEventListener('change', () => {
  if ($('eye-split').checked) advanced.querySelector('.switches').scrollIntoView({block:'center'});
});
$('eye-match').addEventListener('change', () => {
  if ($('eye-match').checked) $('side').scrollIntoView({block:'nearest'});
});
update();
const compare = $('compare');
let dragging;
function syncFocus() {
  $('studio').classList.toggle('focused', !wrap.hidden && !!(dragging || settings.compare));
}
function focusRow(row) {
  dragging?.classList.remove('dragging');
  dragging = row;
  dragging?.classList.add('dragging');
  syncFocus();
}
function startDrag(event) {
  if (event.target.matches('input[type=range]')) focusRow(event.target.closest('.slider'));
}
function endDrag() {
  if (dragging) focusRow(null);
}
for (const type of ['pointerdown','touchstart']) panel.addEventListener(type,startDrag,{passive:true});
for (const type of ['pointerup','pointercancel','touchend','touchcancel','blur']) {
  window.addEventListener(type,endDrag);
}
function showPanel(open) {
  wrap.hidden = !open;
  $('toggle').textContent = open ? '完成' : '調整';
  $('toggle').setAttribute('aria-expanded', open);
  focusRow(null);
  updateScrollHint();
}
$('toggle').onclick = () => showPanel(wrap.hidden);
function original(pressed) {
  settings.compare = pressed;
  compare.setAttribute('aria-pressed', pressed);
  syncFocus();
}
compare.onpointerdown = event => {
  if (!event.isPrimary) return;
  compare.setPointerCapture(event.pointerId);
  original(true);
};
compare.onpointerup = compare.onpointercancel = compare.onlostpointercapture = compare.onblur = () => original(false);
compare.oncontextmenu = event => event.preventDefault();
compare.onkeydown = e => { if (e.key === ' ' || e.key === 'Enter') original(true); };
compare.onkeyup = () => original(false);

const canvas = $('preview'), record = $('record'), playback = $('playback');
let pipeline, fpsTimer, countdown, timer, stats, recorder, capture, file;
function show(id) {
  for (const name of ['home','studio','result']) $(name).hidden = name !== id;
}
function close() {
  clearInterval(fpsTimer);
  clearInterval(countdown);
  clearTimeout(timer);
  if (recorder) {
    recorder.onstop = recorder.onerror = null;
    if (recorder.state !== 'inactive') recorder.stop();
  }
  capture?.getTracks().forEach(t => t.stop());
  pipeline?.close();
  pipeline = stats = capture = recorder = null;
  original(false);
  record.disabled = true;
  $('close').disabled = false;
  $('start').disabled = false;
  $('start').textContent = '開啟前鏡頭與麥克風';
}
function home(message = '') {
  close();
  $('error').textContent = message;
  show('home');
}
$('close').onclick = () => home();
window.addEventListener('pagehide', () => { if (pipeline) home(); });

function measure(start, end, face) {
  const elapsed = end - start;
  stats.frames++;
  stats.draw += elapsed;
  stats.max = Math.max(stats.max, elapsed);
  if (elapsed > 40) stats.slow++;
  if (!face) stats.missing++;
  if (stats.last && start - stats.last > 40) stats.gaps++;
  stats.last = start;
}

const lines = fields => Object.entries(fields).map(([k,v]) =>
  k + ': ' + (Array.isArray(v) ? JSON.stringify(v) : v)).join('\n');
$('copy-diagnostics').onclick = async () => {
  const text = lines(diagnostics.fields());
  const block = $('diagnostic-text');
  if (!block.hidden) {
    block.hidden = true;
    $('copy-diagnostics').textContent = '複製診斷';
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    $('copy-diagnostics').textContent = '已複製';
    setTimeout(() => { if (block.hidden) $('copy-diagnostics').textContent = '複製診斷'; }, 1200);
  } catch (error) {
    diagnostics.error(error);
    block.textContent = '請長按選取診斷文字。\n' + text;
    block.hidden = false;
    $('copy-diagnostics').textContent = '收合診斷';
  }
};
$('start').onclick = async () => {
  $('error').textContent = $('camera-error').textContent = '';
  $('diagnostic-text').hidden = true;
  $('copy-diagnostics').textContent = '複製診斷';
  $('start').disabled = true;
  $('start').textContent = '正在開啟相機與載入模型…';
  $('fps').textContent = '– fps';
  $('status').textContent = '載入中';
  record.textContent = '錄 ' + duration + ' 秒';
  const video = $('source');
  const d = diagnostics = createDiagnostics(video, settings);
  let missingSince;
  function updateStatus(now) {
    const status = missingSince == null ? '鏡像預覽' :
      now - missingSince >= 2000 ? '美顏沒有啟動：找不到臉' : '尋找臉部中';
    if ($('status').textContent !== status) $('status').textContent = status;
  }
  function onReady() {
    showPanel(false);
    show('studio');
    let time = performance.now(), frames = 0, drawMs = 0;
    $('diagnostics').textContent = d.summary();
    // Independent of the camera loop, including before its first callback.
    fpsTimer = setInterval(() => {
      const now = performance.now();
      if (missingSince != null) updateStatus(now);
      if (now-time >= 950) {
        d.recentDraw = (d.drawMs-drawMs) / Math.max(1,d.frames-frames);
        drawMs = d.drawMs;
        $('fps').textContent = ((d.frames-frames)*1000/(now-time)).toFixed(1) + ' fps';
        time = now;
        frames = d.frames;
      }
      $('diagnostics').textContent = d.summary();
    }, 500);
  }
  function onFrame(start, end, face, enabled) {
    if (!current.model) return;
    if (record.disabled && !recorder && !$('camera-error').textContent) record.disabled = false;
    if (stats && recorder.state === 'recording') measure(start, end, face);
    if (!enabled || face) missingSince = undefined;
    else missingSince ??= start;
    updateStatus(end);
  }
  function onInference(start, ms) {
    if (stats && start >= stats.started && recorder.state === 'recording') {
      stats.infer += ms;
      stats.detections++;
    }
  }
  function onError(message) {
    $('camera-error').textContent = message;
    record.disabled = true;
    if (!d.lost) d.error(Error(message));
  }
  const current = pipeline = createPipeline({
    video, canvas, overlay:$('landmarks'), settings, diagnostics:d, onReady, onFrame, onInference, onError,
  });
  try { await current.start(); }
  catch (e) { if (pipeline === current) home(e.message); }
};

function reportFields(blob, elapsed) {
  const camera = pipeline.camera, { loadMs } = pipeline.model;
  const { frames, max, infer, draw, slow, gaps, missing } = stats;
  const mean = n => (n / Math.max(frames,1)).toFixed(2);
  return {
    '測試頁版本':version,
    '迴圈模式':diagnostics.mode, '降頻倍率':diagnostics.stride, '推論次數':stats.detections,
    '回放尺寸':'讀取中…',
    '平均 fps':(frames/elapsed).toFixed(2),
    '處理格數':frames, '最慢一格 (ms)':max.toFixed(2),
    '推論平均 (ms)':(infer/Math.max(stats.detections,1)).toFixed(2), '繪製平均 (ms)':mean(draw),
    ...diagnostics.renderFields(),
    '超過 40 ms 格數':slow, '超過 40 ms 比例':mean(100*slow)+'%',
    '相鄰格間隔超過 40 ms 次數':gaps,
    '沒偵測到臉的格數':missing,
    'blob.type':blob.type, '檔案大小 (bytes)':blob.size, '實際秒數':elapsed.toFixed(3),
    '平均位元率 (Mbps)':(blob.size * 8 / elapsed / 1e6).toFixed(3),
    '實際 track 寬度':camera.width ?? canvas.width, '實際 track 高度':camera.height ?? canvas.height,
    '實際 track fps':camera.frameRate ?? '未提供', 'canvas 尺寸':canvas.width+'×'+canvas.height,
    '推論 delegate':diagnostics.delegate, '模型載入 (ms)':Math.round(loadMs),
    ...Object.fromEntries(Object.entries(sliders).map(([id,label]) => [label,$(id).value])),
    '左右分開調':settings.split ? '開' : '關', '自動對齊':settings.match ? '開' : '關',
    '要補的那隻眼':settings.side === 'left' ? '左眼' : '右眼',
    '螢幕尺寸':screen.width+'×'+screen.height, devicePixelRatio, userAgent:navigator.userAgent,
  };
}
function finish(blob, elapsed) {
  const fields = reportFields(blob, elapsed);
  close();
  const save = $('save');
  save.download = 'beauty-test.' + (blob.type.startsWith('video/mp4') ? 'mp4' : 'webm');
  save.href = URL.createObjectURL(blob);
  file = new File([blob], save.download, { type:blob.type.split(';')[0] });
  $('share').hidden = true;
  try { $('share').hidden = !(navigator.share && navigator.canShare?.({ files:[file] })); } catch (error) { diagnostics.error(error); }
  $('feedback').textContent = '';
  function render() {
    $('report').textContent = lines(fields);
  }
  render();
  show('result');
  function dimensions() {
    clearTimeout(timer);
    const w = playback.videoWidth, h = playback.videoHeight;
    fields['回放尺寸'] = w && h ? w+'×'+h : '無法讀取，仍可下載影片。';
    render();
  }
  timer = setTimeout(dimensions, 8000);
  playback.onloadedmetadata = playback.onerror = dimensions;
  playback.src = save.href;
  playback.load();
}

record.onclick = () => {
  record.disabled = $('close').disabled = true;
  const fail = error => {
    diagnostics.error(error?.error || error || Error('沒有錄到影片'));
    home('錄影失敗，請確認瀏覽器支援畫布錄影，再重新開啟相機。');
  };
  try {
    const mimeType = candidates.find(type => MediaRecorder.isTypeSupported?.(type));
    const options = { videoBitsPerSecond:16000000 };
    if (mimeType) options.mimeType = mimeType;
    capture = pipeline.capture();
    recorder = new MediaRecorder(capture, options);
    const chunks = [];
    let stopped;
    recorder.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
    recorder.onerror = fail;
    recorder.onstop = () => {
      if (!chunks.length) return fail();
      const type = chunks[0].type || recorder.mimeType || mimeType;
      finish(new Blob(chunks,{ type }), ((stopped ?? performance.now()) - started) / 1000);
    };
    recorder.start(1000);
    const started = performance.now();
    stats = { started, detections:0, frames:0, max:0, infer:0, draw:0, slow:0, missing:0, gaps:0 };
    function tick() {
      record.textContent = '剩下 ' + Math.max(0, Math.ceil(duration - (performance.now()-started)/1000)) + ' 秒';
    }
    tick();
    countdown = setInterval(tick, 250);
    timer = setTimeout(() => {
      clearInterval(countdown);
      stopped = performance.now();
      record.textContent = '處理中…';
      if (recorder.state !== 'inactive') recorder.stop();
    }, duration * 1000);
  } catch (error) { fail(error); }
};
$('retry').onclick = () => {
  clearTimeout(timer);
  playback.pause();
  playback.onloadedmetadata = playback.onerror = null;
  playback.removeAttribute('src');
  playback.load();
  URL.revokeObjectURL($('save').href);
  $('save').removeAttribute('href');
  file = null;
  home();
};
$('share').onclick = async () => {
  try { await navigator.share({ files:[file] }); }
  catch (e) { diagnostics.error(e); if (e.name !== 'AbortError') $('feedback').textContent = '無法分享，請改用下載。'; }
};
$('copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText($('report').textContent);
    $('feedback').textContent = '已複製完整報告。';
  } catch (error) { diagnostics.error(error); $('feedback').textContent = '請長按下方報告，選取文字後複製。'; }
};
