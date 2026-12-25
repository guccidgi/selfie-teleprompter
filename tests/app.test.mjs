import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { extname, resolve } from 'node:path';
import { recordingBytes, simulateRecording } from './mp4-fixture.mjs';

if (!process.env.PLAYWRIGHT_DIR) {
  console.error('請設定 PLAYWRIGHT_DIR，指向已安裝的 playwright 套件資料夾。');
  process.exit(2);
}
const require = createRequire(resolve(process.env.PLAYWRIGHT_DIR, 'package.json'));
const { chromium } = require('.');
const microphone = { echoCancellation:false, noiseSuppression:false, autoGainControl:false };
const types = [
  'video/mp4;codecs=avc1,mp4a', 'video/mp4;codecs=hvc1,mp4a', 'video/mp4',
  'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm',
];
const server = createServer(async (req, res) => {
  const path = req.url.split('?')[0];
  const file = path === '/' ? 'index.html' : path.slice(1);
  const mime = /^(beauty|vendor\/mediapipe)\/[\w./-]+$/.test(file) && !file.includes('..')
    ? { '.mjs':'text/javascript', '.js':'text/javascript', '.task':'application/octet-stream', '.wasm':'application/wasm' }[extname(file)]
    : { 'index.html': 'text/html; charset=utf-8', 'manifest.webmanifest': 'application/manifest+json',
      'apple-touch-icon.png': 'image/png', 'icon-512.png': 'image/png', 'community-logo.png': 'image/png',
      'media.mjs':'text/javascript', 'mp4repair.mjs':'text/javascript' }[file];
  if (mime) {
    try {
      const data = await readFile(new URL('../' + file, import.meta.url));
      return res.writeHead(200, { 'Content-Type': mime }).end(data);
    } catch (error) {
      if (error.code !== 'ENOENT') console.error(error);
    }
  }
  res.writeHead(404).end();
});

const errors = [], external = [];
let browser, origin;
async function openPage(mode = 'share', assets = [], { eyeMatch = false } = {}) {
  const context = await browser.newContext({
    viewport: { width: 402, height: 874 }, deviceScaleFactor: 3, hasTouch: true, isMobile: true,
  });
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin === origin) {
      if (/^\/(beauty|vendor)\//.test(url.pathname)) assets.push(url.pathname);
      if (mode === 'missing' && url.pathname.startsWith('/vendor/')) return route.fulfill({ status: 404 });
      return route.continue();
    }
    external.push(url.href);
    return route.abort();
  });
  const page = await context.newPage();
  // First WebGL frames can block touch dispatch on Chromium's software GPU.
  page.setDefaultTimeout(['beauty','debug'].includes(mode) ? 30000 : 10000);
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => {
    if (mode === 'github' && m.location().url.startsWith('https://api.github.com/') &&
        m.text().startsWith('Failed to load resource:')) return; // Simulated HTTP and offline failures.
    if (mode === 'missing' && m.location().url.endsWith('.task') && m.text().includes('404')) return;
    if (m.type() === 'error') errors.push(m.text());
  });
  await page.addInitScript(mode => {
    const log = window.log = { requests: [], locks: [], releases: 0, revoked: [] };
    log.webgl = 0;
    const proto = HTMLCanvasElement.prototype;
    const { getContext, captureStream } = proto;
    proto.getContext = function(kind, ...args) {
      if (kind.includes('webgl')) log.webgl++;
      return getContext.call(this, kind, ...args);
    };
    proto.captureStream = function(...args) {
      const capture = captureStream.apply(this, args);
      log.capture = { args, track:capture.getVideoTracks()[0], canvas:this };
      return capture;
    };
    const devices = navigator.mediaDevices;
    const get = devices.getUserMedia.bind(devices);
    devices.getUserMedia = async constraints => {
      log.requests.push(constraints);
      if (log.rejectAudio && log.requests.length === 1) throw new DOMException('Audio', 'OverconstrainedError');
      if (mode === 'denied') throw new DOMException('Denied', 'NotAllowedError');
      log.stream = await get(constraints);
      return log.stream;
    };
    Object.defineProperty(navigator, 'wakeLock', { value: mode === 'empty' ? undefined : {
      async request(type) {
        log.locks.push(type);
        return { async release() { log.releases++; } };
      },
    } });
    navigator.canShare = data => mode === 'share' && data.files?.[0] instanceof File;
    navigator.share = async data => {
      if (log.cancelShare) throw new DOMException('Cancelled', 'AbortError');
      log.shared = data.files[0].size;
      log.sharedName = data.files[0].name;
    };
    const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = blob => { log.blob = blob; return create(blob); };
    URL.revokeObjectURL = url => { log.revoked.push(url); revoke(url); };
    window.MediaRecorder = class extends MediaRecorder {
      constructor(stream, options) {
        super(stream, options);
        log.raw = stream === log.stream;
        log.options = options;
        log.recorder = this;
      }
      start(slice) { log.slice = slice; return super.start(slice); }
      stop() {
        // Observe stopping synchronously, before the native stop event switches screens.
        log.rotateAtStop = document.querySelector('#rotate').getClientRects().length > 0;
        return super.stop();
      }
    };
    if (['paste','queue','debug','github'].includes(mode)) Object.defineProperty(navigator, 'clipboard', { value: {
      async writeText(text) {
        if (log.denyCopy) throw new DOMException('Denied', 'NotAllowedError');
        log.clipboard = text;
      },
      async readText() {
        if (log.clipboard === undefined) throw new DOMException('Denied', 'NotAllowedError');
        return log.clipboard;
      },
    } });
    if (mode === 'insecure') Object.defineProperty(window, 'isSecureContext', { value: false });
    if (mode === 'unsupported') window.MediaRecorder = undefined;
  }, mode);
  const url = new URL(origin);
  if (mode !== 'share') url.searchParams.set('countdown','1');
  if (['debug','github'].includes(mode)) url.searchParams.set('debug','1');
  if (eyeMatch) url.searchParams.set('eyematch','1');
  const response = await page.goto(url.href);
  assert.equal(response.status(), 200, '無法開啟 index.html');
  await page.locator('textarea#script').waitFor();
  assert.ok(await page.isVisible('button#go'));
  assert.equal(await page.evaluate(() => log.requests.length), 0);
  return page;
}

async function camera(page) {
  await page.tap('#go');
  await page.waitForFunction(() => {
    const v = document.querySelector('#preview');
    return v.videoWidth && !v.paused && !document.querySelector('#rec').disabled;
  });
}
async function visibility(page, value) {
  await page.evaluate(value => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value });
    document.dispatchEvent(new Event('visibilitychange'));
  }, value);
}
const offset = page => page.locator('#copy').evaluate(el => -new DOMMatrix(getComputedStyle(el).transform).m42 || 0);
const font = page => page.locator('#copy p').first().evaluate(el => getComputedStyle(el).fontSize);
const background = page => page.locator('#prompter').evaluate(el => getComputedStyle(el).backgroundColor);
const speed = page => page.locator('#speed-value').textContent();
async function checkSpeed(page, value) {
  assert.equal(await page.innerText('#quick output'), value + ' 字/分');
  assert.equal(await speed(page), String(value));
  assert.equal(await page.evaluate(() => localStorage.getItem('tp.speed')), String(value));
  assert.equal(await page.isDisabled('#quick-minus'), value === 120);
  assert.equal(await page.isDisabled('#quick-plus'), value === 480);
}
async function quickSteps(page, steps) {
  await page.locator(steps > 0 ? '#quick-plus' : '#quick-minus').evaluate((button, n) => {
    for (let i = 0; i < n; i++) button.click();
  }, Math.abs(steps));
}
async function targets(page) {
  const small = await page.locator('button:visible,a:visible,input:visible,[role=button]:visible').evaluateAll(els =>
    els.filter(el => el.offsetWidth < 48 || el.offsetHeight < (el.closest('#drawer') ? 44 : 48)).map(el => el.id));
  assert.deepEqual(small, []);
}

async function dragUp(page, distance) {
  await page.mouse.move(150, 260);
  await page.mouse.down();
  await page.mouse.move(150, 260 - distance, { steps: 4 });
  await page.mouse.up();
}

async function measure(page, rate, count) {
  const delta = await page.locator('#copy').evaluate(async el => {
    const y = () => new DOMMatrix(getComputedStyle(el).transform).m42;
    const start = y();
    await new Promise(resolve => setTimeout(resolve, 2000));
    return { pixels: start - y(), height: el.getBoundingClientRect().height };
  });
  const expected = delta.height * (rate / 60 * 2) / count;
  assert.ok(Math.abs(delta.pixels / expected - 1) <= 0.1, JSON.stringify({ rate, expected, ...delta }));
  console.log(rate + ' 字／分，2 秒實測 ' + delta.pixels.toFixed(1) + ' px，預期 ' + expected.toFixed(1) + ' px');
}

async function recording(page, seconds, raw = true) {
  const initial = await offset(page);
  // Snapshot each number while it is displayed, before slow browser round trips
  // can cross from countdown into a moving recording.
  await page.evaluate(() => {
    const counter = document.querySelector('#countdown');
    log.countdown = [];
    const observer = new MutationObserver(() => {
      if (counter.hidden) return observer.disconnect();
      log.countdown.push({
        number: Number(counter.innerText),
        visible: !!counter.getClientRects().length,
        controlsHidden: ['next','settings','to-script'].every(id => !document.getElementById(id).getClientRects().length),
        started: !!log.slice,
        offset: -new DOMMatrix(getComputedStyle(document.querySelector('#copy')).transform).m42 || 0,
      });
    });
    observer.observe(counter, { childList:true, attributes:true, attributeFilter:['hidden'] });
  });
  await page.tap('#rec');
  await page.waitForFunction(() => log.recorder?.state === 'recording');
  assert.deepEqual(await page.evaluate(() => log.countdown), Array.from({length:seconds},(_,i) => ({
    number:seconds-i, visible:true, controlsHidden:true, started:false, offset:initial,
  })));
  assert.ok(await page.isHidden('#to-script'));
  assert.ok(await page.isHidden('#next'));
  assert.ok(await page.isHidden('#settings'));
  assert.ok(await page.isHidden('#drawer'));
  assert.ok(await page.isHidden('#countdown'));
  assert.deepEqual(await page.evaluate(() => [log.slice, log.raw]), [1000, raw]);
  assert.deepEqual(await page.evaluate(() => log.requests[0].audio), microphone);
  if (!raw) assert.deepEqual(await page.evaluate(() => log.capture.args), []);
  assert.ok(await page.evaluate(() => {
    const [video] = log.recorder.stream.getVideoTracks();
    return log.recorder.stream.getAudioTracks()[0] === log.stream.getAudioTracks()[0] &&
      (log.raw ? video === log.stream.getVideoTracks()[0] :
        video === log.capture.track && log.capture.canvas === document.querySelector('#beauty-view'));
  }));
  const mimeType = await page.evaluate(types => types.find(t => MediaRecorder.isTypeSupported(t)), types);
  assert.deepEqual(await page.evaluate(() => log.options), {
    ...(mimeType ? { mimeType } : {}), videoBitsPerSecond: 16000000, audioBitsPerSecond: 192000,
  });
}

async function result(page, share) {
  await page.locator('#result').waitFor();
  await targets(page);
  await page.locator('#playback').evaluate(async v => { v.muted = true; await v.play(); });
  await page.waitForFunction(() => {
    const v = document.querySelector('#playback');
    return v.videoWidth && v.currentTime > 0;
  });
  const info = await page.evaluate(() => ({
    size: log.blob.size, type: log.blob.type, state: log.recorder.state,
    ended: log.stream.getTracks().every(t => t.readyState === 'ended'),
    released: log.locks.length === log.releases,
  }));
  assert.ok(info.size > 0 && info.ended && info.released);
  assert.equal(info.state, 'inactive');
  assert.match(info.type, /^video\/(mp4|webm)/);
  const link = page.locator('a#save-download[download]');
  const name = await link.getAttribute('download');
  assert.match(name, share ? /^測試A-\d{8}-\d{4}\.(mp4|webm)$/ : /^teleprompter-\d{8}-\d{4}\.(mp4|webm)$/);
  assert.ok(name.endsWith(info.type.startsWith('video/mp4') ? '.mp4' : '.webm'));
  assert.equal(await link.getAttribute('href'), await page.locator('#playback').getAttribute('src'));
  assert.equal(await page.isVisible('#save-share'), share);
  assert.ok(await page.isHidden('#shoot-next'));
  if (share) {
    await page.evaluate(() => { log.cancelShare = true; });
    await page.tap('#save-share');
    assert.ok(await page.isHidden('#shoot-next'));
    assert.equal(await page.textContent('#pending'), '待錄 1 篇');
    await page.evaluate(() => { log.cancelShare = false; });
    await page.tap('#save-share');
    assert.equal(await page.evaluate(() => log.shared), info.size);
    assert.equal(await page.evaluate(() => log.sharedName), name);
    assert.ok(await page.isVisible('#shoot-next'));
  }
  const url = await link.getAttribute('href');
  await page.tap('#retake');
  if (!share) {
    await page.tap('#cancel-retake');
    assert.ok(await page.isVisible('#result'));
    await page.tap('#retake');
    await page.tap('#confirm-retake');
  }
  await page.waitForFunction(() => !document.querySelector('#rec').disabled && document.querySelector('#preview').videoWidth);
  assert.equal(await offset(page), 0);
  assert.ok(await page.evaluate(url => log.revoked.includes(url), url));
  await page.tap('#to-script');
  await page.locator('#script').waitFor();
  assert.equal(await page.textContent('#pending'), share ? '待錄 0 篇' : '待錄 1 篇');
  assert.ok(await page.evaluate(() => log.stream.getTracks().every(t => t.readyState === 'ended') && log.releases === log.locks.length));
  await page.context().close();
}

const items = '#library button.script-item';
const current = items + '[aria-current="true"]';
const libraryData = page => page.evaluate(() => JSON.parse(localStorage.getItem('tp.scripts')));
const cardTitles = page => page.locator(items + ' span').allTextContents();
const toggle = (page, name) => page.locator('.card').filter({ has: page.getByText(name, { exact: true }) }).locator('.mark');

async function queueTests() {
  const page = await openPage('queue');
  const old = ['A', 'B', 'C'].map(id => ({ id, title: id, text: '  ' + id.repeat(88) + '\n〇 ', updated: 123 }));
  await page.evaluate(data => localStorage.setItem('tp.scripts', JSON.stringify(data)), old);
  await page.reload();
  assert.equal(await page.getByText('待錄 3 篇', { exact: true }).count(), 1);
  await editor(page, 3, 'A', old[0].text);
  assert.deepEqual((await libraryData(page)).map(({ id, title, text, updated }) => ({ id, title, text, updated })), old);
  await toggle(page, 'B').tap();
  await page.reload();
  assert.deepEqual(await cardTitles(page), ['A', 'C', 'B']);
  assert.equal(await page.textContent('#pending'), '待錄 2 篇');
  assert.match(await toggle(page, 'B').textContent(), /✓.*已錄/);
  assert.ok(await page.locator(items).last().evaluate(el => +getComputedStyle(el).opacity < 1));
  await camera(page);
  assert.match(await page.textContent('#progress'), /待錄 2 篇中的第 1 篇.*A/);
  await dragUp(page, 70);
  assert.ok(await offset(page) > 0);
  await page.tap('#next');
  assert.match(await page.textContent('#progress'), /第 2 篇.*C/);
  assert.equal(await page.textContent('#copy'), old[2].text.replace('\n', ''));
  assert.equal(await offset(page), 0);
  assert.equal(await page.evaluate(() => log.requests.length), 1);
  await recording(page, 1);
  await page.waitForFunction(() => document.querySelector('#elapsed').textContent === '00:01');
  await page.tap('#rec');
  await page.locator('#result').waitFor();
  assert.ok(await page.isHidden('#shoot-next'));
  for (let n = 0; n < 2; n++) {
    const [download] = await Promise.all([page.waitForEvent('download'), page.tap('#save-download')]);
    assert.match(download.suggestedFilename(), /^C-\d{8}-\d{4}\.(mp4|webm)$/);
  }
  assert.equal(await page.textContent('#pending'), '待錄 1 篇');
  assert.deepEqual(await cardTitles(page), ['A', 'B', 'C']);
  const saved = (await libraryData(page)).find(item => item.id === 'C');
  assert.equal(saved.recordCount, 1);
  assert.ok(saved.lastRecordedAt > 0);
  await page.getByRole('button', { name: '拍下一篇' }).tap();
  await page.locator('#rec:enabled').waitFor();
  assert.match(await page.textContent('#progress'), /第 1 篇.*A/);
  assert.equal(await offset(page), 0);
  await page.tap('#to-script');
  await page.reload();
  await page.getByRole('button', { name: '複製拍攝進度' }).tap();
  const report = await page.evaluate(() => log.clipboard);
  assert.match(report, /A.*未錄.*—/);
  assert.match(report, /B.*已錄.*—/);
  assert.match(report, /C.*已錄.*\d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
  assert.ok(!report.includes('〇'));
  await page.evaluate(() => { log.denyCopy = true; });
  await page.tap('#copy-log');
  assert.equal(await page.inputValue('dialog[open] textarea[readonly]'), report);
  await page.locator('dialog[open] button').tap();
  await toggle(page, 'C').tap();
  assert.equal(await page.textContent('#pending'), '待錄 2 篇');
  assert.equal((await libraryData(page)).find(item => item.id === 'C').recordCount, 1);
  await toggle(page, 'C').tap();
  await camera(page);
  await page.tap('#rec');
  await page.waitForFunction(() => log.recorder?.state === 'recording');
  await page.waitForTimeout(600);
  await page.tap('#rec');
  await Promise.all([page.waitForEvent('download'), page.tap('#save-download')]);
  assert.match(await page.textContent('#shoot-next'), /都拍完了/);
  await page.tap('#shoot-next');
  await page.locator('#home').waitFor();
  assert.match(await page.textContent('#notice'), /都拍完了/);
  assert.equal(await page.textContent('#pending'), '待錄 0 篇');
  await camera(page);
  assert.ok(await page.isDisabled('#next'));
  assert.match(await page.textContent('#progress'), /都拍完了.*A/);
  await page.tap('#to-script');
  await page.context().close();
  console.log('通過：舊清單、手動標記、跳篇、下載去重、接拍、全部完成與複製紀錄');
}
const upload = (name, text) => ({
  name, mimeType: name.endsWith('.txt') ? 'text/plain' : 'text/markdown', buffer: Buffer.from(text),
});
async function layoutCheck(page, selectors) {
  await targets(page);
  const issues = await page.evaluate(selectors => {
    const problems = [], boxes = [];
    for (const el of document.querySelectorAll(selectors)) {
      if (!el.getClientRects().length) continue;
      const rect = el.getBoundingClientRect(), name = el.id || el.className || el.tagName;
      if (rect.left < 0 || rect.top < 0 || rect.right > innerWidth || rect.bottom > innerHeight)
        problems.push(name + ' 超出畫面');
      if (getComputedStyle(el).pointerEvents !== 'none' &&
          !el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)))
        problems.push(name + ' 被遮住');
      for (const other of boxes) {
        const b = other.rect;
        if (rect.left < b.right && rect.right > b.left && rect.top < b.bottom && rect.bottom > b.top)
          problems.push(name + ' 與 ' + other.name + ' 重疊');
      }
      boxes.push({ rect, name });
    }
    return problems;
  }, selectors);
  assert.deepEqual(issues, [], page.viewportSize().height + 'px ' + issues.join('、'));
}
const cameraLayout = '#prompter, #camera button, #quick output, #countdown, #elapsed, #dim, #gesture-help';
const beautyLayout = cameraLayout + ', #beauty-caption';
const gestures = '上下拖稿子：選從哪一句開始\n錄影中點一下稿子：暫停或繼續捲動';
const tab = (page, name) => page.getByRole('tab', { name, exact: true });
const choice = (page, label) => page.locator('#beauty-panel').getByRole('button', { name: label, exact: true });
const finishBeauty = page => page.getByRole('button', { name:'完成', exact:true }).tap();
const beautyValues = page => page.evaluate(() => JSON.parse(localStorage.getItem('tp.beauty')));
const sliderValue = page => page.inputValue('#beauty-slider');
const features = ['美膚','大眼','眉毛','蘋果肌','法令紋','抬頭紋','尖下巴','大小眼'];
async function checkPreview(page, bottom = page.viewportSize().height) {
  const boxes = await page.locator('#preview, #beauty-view').evaluateAll(els => els.map(el => {
    const r = el.getBoundingClientRect(), style = getComputedStyle(el);
    return [r.left,r.top,r.right,r.bottom,style.objectFit,style.objectPosition];
  }));
  assert.ok(boxes.length);
  for (const box of boxes) assert.deepEqual(box,[0,0,402,bottom,'cover','50% 50%']);
}
async function checkBeautyMode(page, compare = false, expected = features) {
  await page.evaluate(() => document.documentElement.style.setProperty('--bottom','34px'));
  for (const id of ['prompter','copy','progress','hint','quick','controls','rec','settings','dim']) {
    assert.ok(await page.isHidden('#'+id), '美顏模式仍顯示 '+id);
  }
  for (const [label,icon] of [['取消','✕'],['完成','✓']]) {
    const btn = page.locator('#drawer button[aria-label="'+label+'"]');
    assert.ok(await btn.isVisible());
    assert.equal(await btn.textContent(),icon);
  }
  assert.equal(await page.isVisible('#compare'),compare);
  assert.equal(await page.locator('#drawer [role=tab]:visible').count(),2);
  const items = page.locator('#beauty-grid button:visible');
  assert.deepEqual(await items.allTextContents(),expected);
  assert.equal(await page.locator('#beauty-panel button').filter({hasText:/^(眼睛|單眼補齊)$/}).count(),0);
  assert.equal(await page.locator('#beauty-panel button').filter({hasText:/^(關|淡|濃)$/}).count(),0);
  const slider = page.locator('#beauty-panel input[type=range]');
  assert.ok(await slider.isVisible());
  assert.deepEqual(await slider.evaluate(s => [s.min,s.max,s.step]),['0','100','1']);
  assert.equal(await page.textContent('#beauty-value'),await slider.inputValue());
  assert.equal(await page.textContent('#beauty-minus'),'−');
  assert.equal(await page.textContent('#beauty-plus'),'＋');
  await layoutCheck(page,'#drawer button, #beauty-slider, #beauty-value, #beauty-caption, #beauty-status, #eye-notice, #compare');
  const {height} = page.viewportSize();
  const rect = await page.locator('#drawer').evaluate(el => {
    const {top,bottom} = el.getBoundingClientRect();
    const fits = !el.scrollTop && el.scrollHeight<=el.clientHeight && el.scrollWidth<=el.clientWidth;
    const rows = [...el.querySelectorAll('#beauty-grid button')].map(b => b.getBoundingClientRect().top);
    const ordered = rows.every((y,i)=>y===rows[i<4?0:4]) && rows[0]<rows[4] &&
      el.querySelector('#beauty-slider').getBoundingClientRect().bottom<=rows[0] &&
      el.querySelector('#beauty-done').getBoundingClientRect().top>=rows[4]+44;
    return {top,bottom,fits,ordered};
  });
  assert.ok(rect.fits && rect.ordered,JSON.stringify(rect));
  assert.ok(rect.top/height >= (height===660 ? .58 : .66), JSON.stringify(rect));
  assert.equal(rect.bottom,height-34,'面板應貼齊底部安全區');
  await checkPreview(page,rect.top);
  if (compare) {
    const pill = await page.locator('#compare').boundingBox();
    const gap = rect.top - pill.y - pill.height;
    assert.ok(gap>=0 && gap<=12 && pill.x>201,JSON.stringify(pill));
    console.log(height+'px 美顏面板上緣',rect.top,(100*rect.top/height).toFixed(1)+'%');
  }
}
async function openBeauty(page) {
  await page.tap('#settings');
  await tab(page, '美顏').tap();
  assert.ok(await page.isVisible('#drawer #beauty-panel'));
  assert.ok(await page.isHidden('#dim'));
}

async function repairTests() {
  for (const raw of [true,false]) {
    const assets = [], page = await openPage('debug',assets);
    await simulateRecording(page);
    await camera(page);
    if (!raw) {
      await openBeauty(page);
      await slide(page,37);
      await page.locator('#beauty-view').waitFor();
      await finishBeauty(page);
    }
    await recording(page,1,raw);
    await page.tap('#rec');
    await page.locator('#result').waitFor();
    const link = page.locator('#save-download');
    assert.equal(await link.getAttribute('href'),await page.getAttribute('#playback','src'));
    const download = await link.evaluate(async a => Array.from(new Uint8Array(await (await fetch(a.href)).arrayBuffer())));
    assert.deepEqual(download,Array.from(recordingBytes(1)));
    await page.tap('#save-share');
    assert.deepEqual(await page.evaluate(async () => Array.from(new Uint8Array(await sharedFile.arrayBuffer()))),download);
    if (raw) assert.deepEqual(assets,[]);
    else {
      await page.tap('#retake');
      await page.tap('#copy-diagnostics');
      assert.match(await page.evaluate(() => log.clipboard),/最近一次錄影修補筆數: 1/);
    }
    await page.context().close();
  }
  console.log('通過：原始與美顏錄影的回放、下載、分享都使用修補後的 MP4，重拍仍可查修補筆數');
}

async function microphoneTests() {
  const page = await openPage('debug');
  await page.evaluate(() => { log.rejectAudio = true; });
  await camera(page);
  const requests = await page.evaluate(() => log.requests);
  assert.deepEqual(requests.map(r => r.audio), [microphone, true]);
  assert.deepEqual(requests[0].video, requests[1].video);
  // Diagnostics are created later, when beauty is enabled on the same stream.
  await openBeauty(page);
  await slide(page,37);
  await page.locator('#beauty-view').waitFor();
  await finishBeauty(page);
  await page.tap('#copy-diagnostics');
  assert.match(await page.evaluate(() => log.clipboard), /fallback: .*麥克風.*OverconstrainedError/);
  await recording(page,1,false);
  await page.waitForTimeout(1100);
  await page.tap('#rec');
  await page.locator('#result').waitFor();
  assert.ok(await page.evaluate(() => log.blob.size > 0 && log.requests.length === 2));
  await page.context().close();
  console.log('通過：麥克風限制不相容時重試一次，延後開啟美顏仍可診斷與錄影');
}

async function quickSpeedTests() {
  const page = await openPage('queue');
  await camera(page);
  assert.deepEqual(await page.locator('#quick > *').evaluateAll(els =>
    els.map(el => [el.localName, el.textContent, el.getAttribute('aria-label')])), [
    ['button','−','減速'], ['output','240 字/分','每分鐘字數'], ['button','＋','加速'],
  ]);
  assert.equal(await page.locator('#speed-200, #speed-240, #speed-300').count(), 0);
  assert.match(await page.locator('#quick output').evaluate(el => getComputedStyle(el).fontVariantNumeric), /tabular-nums/);
  await page.tap('#quick-minus');
  await checkSpeed(page,230);
  await page.tap('#quick-plus');
  await checkSpeed(page,240);
  await page.tap('#settings');
  await page.tap('#speed-plus');
  await checkSpeed(page,250);
  await page.tap('#quick-minus');
  await checkSpeed(page,240);
  await quickSteps(page,-12);
  await checkSpeed(page,120);
  await quickSteps(page,36);
  await checkSpeed(page,480);
  for (const [sign,value] of [['plus',230],['minus',220]]) {
    await page.evaluate(() => localStorage.setItem('tp.speed','225'));
    await page.reload();
    await camera(page);
    await checkSpeed(page,225);
    await page.tap('#quick-' + sign);
    await checkSpeed(page,value);
  }

  // Advance just the page clock so a late release or an extra click is observable.
  const now = Date.now();
  await page.clock.install({time:now});
  await page.clock.pauseAt(now + 1000);
  const hold = async sign => {
    const button = page.locator('#quick-' + sign);
    const r = await button.boundingBox();
    await page.mouse.move(r.x + r.width/2, r.y + r.height/2);
    await page.mouse.down();
    await page.clock.runFor(390);
    const before = Number(await speed(page));
    await page.clock.runFor(260);
    const after = Number(await speed(page));
    assert.equal(after - before, sign === 'plus' ? 30 : -30);
    return after;
  };
  for (const stop of ['release','leave','cancel']) {
    const value = await hold(stop === 'leave' ? 'minus' : 'plus');
    if (stop === 'leave') await page.mouse.move(10,10);
    if (stop === 'cancel') await page.dispatchEvent('#quick-plus','pointercancel',{pointerId:1});
    if (stop !== 'release') {
      await page.clock.runFor(500);
      await checkSpeed(page,value);
    }
    await page.mouse.up();
    await page.clock.runFor(500);
    await checkSpeed(page,value);
  }
  await page.context().close();
  console.log('通過：調速單按、對齊、上下限、長按連發與停止、設定雙向同步');
}

async function checkControls(page, state, expectedPositions) {
  const standby = state === '待機';
  const speeds = ['quick-minus','quick-plus'];
  const buttons = standby ? ['to-script','back','rec','next','settings'] : ['back','rec'];
  const visible = await page.locator('#camera button:visible').evaluateAll(els => els.map(el => el.id));
  assert.deepEqual(visible.sort(), [...speeds, ...buttons].sort(), state);
  assert.equal(await page.isVisible('#elapsed'), !standby);
  assert.equal(await page.isVisible('#countdown'), state === '倒數');
  assert.ok(await page.isHidden('#hint') && await page.isHidden('#progress'));
  await layoutCheck(page, cameraLayout);
  assert.ok((await page.locator('#quick').boundingBox()).width <= 174);
  const rects = await page.locator('#camera button:visible, #quick output:visible, #elapsed:visible').evaluateAll(els =>
    Object.fromEntries(els.map(el => [el.id, el.getBoundingClientRect().toJSON()])));
  const used = page.viewportSize().height - Math.min(...Object.values(rects).map(r => r.top));
  assert.ok(used <= 190, state + ' 佔用 ' + used + 'px');
  const positions = ['quick-minus','quick-value','quick-plus'].map(id => rects[id]);
  for (const r of positions) {
    assert.equal(r.top, positions[0].top);
    for (const id of standby ? buttons : [...buttons, 'elapsed']) assert.ok(r.bottom <= rects[id].top);
  }
  if (expectedPositions) assert.deepEqual(positions, expectedPositions, state + ' 調速鍵移位');
  console.log(page.viewportSize().height + 'px ' + state + ' 控制區 ' + used + 'px');
  return positions;
}

async function cameraHints(height) {
  const assets = [], page = await openPage('raw', assets, {eyeMatch:true});
  await page.setViewportSize({ width:402, height });
  await page.fill('#title','A');
  await page.fill('#script','〇。'.repeat(100));
  await page.tap('#new');
  await page.fill('#title','B');
  await camera(page);
  assert.ok(await page.isVisible('#progress'));
  assert.match(await page.innerText('#progress'), /待錄 2 篇中的第 2 篇.*B/);
  assert.equal(await page.innerText('#hint'), gestures);
  await layoutCheck(page, '#progress, #hint, #camera button');
  if (height === 660) {
    await page.tap('#quick-minus');
    assert.ok(await page.isHidden('#hint'));
    await checkSpeed(page,230);
  }
  await page.waitForTimeout(2500);
  assert.ok(await page.isHidden('#progress'));
  if (height === 874) {
    assert.ok(await page.isVisible('#hint'));
    await page.waitForTimeout(2800);
    assert.ok(await page.isHidden('#hint'));
  }
  await checkControls(page, '待機');
  await page.tap('#next');
  assert.ok(await page.isVisible('#progress'));
  assert.match(await page.innerText('#progress'), /第 1 篇.*A/);
  await page.waitForTimeout(2500);
  await checkControls(page, '待機');
  await dragUp(page,120);
  assert.ok(await offset(page)>100);
  await page.tap('#settings');
  await page.tap('#speed-plus');
  const state = async () => [await offset(page),await speed(page),await background(page),await page.getAttribute('#prompter','aria-pressed')];
  const before = await state();
  assert.equal(await tab(page,'提詞').getAttribute('aria-selected'),'true');
  assert.equal(await page.innerText('#gesture-help'), gestures);
  await layoutCheck(page, cameraLayout);
  await tab(page,'美顏').tap();
  await checkBeautyMode(page);
  assert.ok(await choice(page,'尖下巴').isVisible());
  assert.equal(await choice(page,'下巴').count(),0);
  await finishBeauty(page);
  assert.ok(await page.isHidden('#drawer'));
  for (const id of ['prompter','copy','quick','controls']) assert.ok(await page.isVisible('#'+id));
  assert.deepEqual(await state(),before);
  await page.tap('#settings');
  assert.equal(await tab(page,'美顏').getAttribute('aria-selected'),'true');
  await checkBeautyMode(page);
  await tab(page,'提詞').tap();
  for (const id of ['prompter','copy','dim','quick','controls']) assert.ok(await page.isVisible('#'+id));
  assert.deepEqual(await state(),before);
  assert.ok(await page.isHidden('#beauty-done'));
  await tab(page,'美顏').tap();
  await page.reload();
  await camera(page);
  assert.ok(await page.isHidden('#hint'));
  await page.tap('#settings');
  assert.ok(await page.isVisible('#drawer #beauty-panel'));
  await checkBeautyMode(page);
  await tab(page,'提詞').tap();
  assert.ok(await page.isVisible('#dim'));
  assert.ok(await page.isHidden('#beauty-panel'));
  assert.deepEqual(assets, []);
  await page.context().close();
  console.log('通過：進度淡出、首次手勢說明、設定分頁記憶與全關零載入', height);
}
async function slide(page,value) {
  await page.fill('#beauty-slider',String(value));
  assert.equal(await page.textContent('#beauty-value'),String(value));
}
async function setEffect(page, effect, value) {
  await choice(page,effect).tap();
  assert.equal(await page.isVisible('#beauty-scope'),['大眼','大小眼'].includes(effect));
  await slide(page,value);
}

const homeLayout = '#home header > *, #pending, #library-hint, #library, .tools button, #github summary, #notice, .editor, #copy-log, #go';
async function homeProgress() {
  const page = await openPage('queue');
  assert.deepEqual(await page.locator('#home header > *').evaluateAll(els=>els.map(el=>el.tagName)),['IMG','H1']);
  assert.equal(await page.textContent('#home header h1'),'自拍提詞機');
  const logButton = page.getByRole('button',{name:'複製拍攝進度',exact:true});
  assert.equal(await logButton.getAttribute('id'),'copy-log');
  assert.equal(await logButton.locator('small').textContent(),'貼給 AI，讓它知道哪幾篇拍完了');
  await page.fill('#title','A');
  await toggle(page,'A').tap();
  await page.tap('#new');
  await page.fill('#title','B');
  for (const height of [660,874]) {
    await page.setViewportSize({width:402,height});
    assert.equal(await page.locator('#home').evaluate(el=>el.scrollTop),0);
    await layoutCheck(page,homeLayout);
    const editor = await page.locator('.editor').boundingBox();
    const button = await logButton.boundingBox();
    const go = await page.locator('#go').boundingBox();
    assert.ok(editor.y+editor.height<=button.y && button.y+button.height<=go.y);
    assert.ok(go.y+go.height<=height);
    assert.ok(await logButton.evaluate(el=>{
      const text = el.querySelector('small');
      return el.scrollWidth<=el.clientWidth && text.offsetHeight<=Math.ceil(parseFloat(getComputedStyle(text).lineHeight)) &&
        getComputedStyle(el).justifyContent==='center';
    }));
  }
  await logButton.tap();
  assert.equal(await page.evaluate(()=>log.clipboard),'A｜已錄｜最後錄影 —\nB｜未錄｜最後錄影 —');
  await page.context().close();
  console.log('通過：標題列、編輯區下方的複製按鈕、單行說明與拍攝進度格式');
}

async function brandLinks(page, intro, go) {
  const links = intro.locator('a');
  assert.equal(await links.count(), 2, '首頁介紹應有 YouTube 和社群兩列連結');
  const expected = [
    ['https://www.youtube.com/@GuccixAI', '看我怎麼用 AI 做內容', 'YouTube｜Gucci x AI'],
    ['https://www.guccidgi.com/join-ai-skool-prompter', '完整做法在《AI 效率革命聯盟》', '一人事業的工作流實戰'],
  ];
  const rows = [];
  for (const [i,[href,title,subtitle]] of expected.entries()) {
    const link = links.nth(i);
    assert.equal(await link.getAttribute('href'), href);
    assert.equal(await link.getAttribute('target'), '_blank');
    assert.equal(await link.getAttribute('rel'), 'noopener noreferrer');
    assert.equal(await link.getAttribute('ping'), null);
    assert.deepEqual((await link.innerText()).split('\n'), [title,subtitle]);
    const row = await link.boundingBox();
    assert.ok(row.height >= 48 && row.width === go.width);
    assert.ok(row.x >= 0 && row.x + row.width <= page.viewportSize().width);
    assert.ok(await link.evaluate(el => el.scrollWidth <= el.clientWidth));
    rows.push(row);
  }
  assert.equal(rows[0].height, rows[1].height);
  assert.ok(rows[0].y + rows[0].height <= rows[1].y);
  assert.equal(await links.first().locator('svg').count(), 1);
  const logo = links.last().locator('img');
  assert.equal(await logo.getAttribute('src'), './community-logo.png');
  assert.ok(await logo.getAttribute('alt'));
  assert.ok(await logo.evaluate(img => img.complete && img.naturalWidth > 0 &&
    img.hasAttribute('width') && img.hasAttribute('height') &&
    img.width === img.height && img.width >= 36 && img.width <= 40));
}

async function homeIntro(page) {
  const { height } = page.viewportSize();
  const intro = page.locator('#home #brand-intro');
  assert.deepEqual(await intro.locator('h2, p').allTextContents(), [
    'AI 一人事業 OS',
    '忙著服務客戶，YouTube 長片還是每天上架。',
    '選題、查資料、寫稿、審稿，交給 AI Agent 跑完，你只做判斷。',
    '這個提詞機，是其中「開拍」那一步。',
  ]);
  assert.equal(await page.locator('link[rel~=preconnect], link[rel~=prefetch], link[rel~=dns-prefetch]').count(), 0);
  const go = await page.locator('#go').boundingBox();
  assert.equal(await page.locator('#home').evaluate(el => el.scrollTop), 0);
  assert.ok(go.y >= 0 && go.y + go.height <= height, '前往拍攝必須完整留在首屏');
  assert.ok((await intro.boundingBox()).y >= go.y + go.height);
  await page.mouse.move(go.x + go.width/2, go.y + go.height/2);
  await page.mouse.wheel(0,height);
  await page.waitForFunction(() => document.querySelector('#brand-intro').getBoundingClientRect().bottom <= innerHeight + 1);
  await brandLinks(page, intro, go);
  await layoutCheck(page, '#go, #brand-intro > *');
  assert.ok(await intro.locator('p').evaluateAll(lines => lines.every(p =>
    p.clientHeight <= Math.ceil(parseFloat(getComputedStyle(p).lineHeight)) && p.scrollWidth <= p.clientWidth)));
  assert.deepEqual(external, [], '首頁不應預先連線到 YouTube、社群或其他外站');
  console.log('通過：首頁介紹、YouTube 與社群兩列連結、首屏按鈕與捲動',height);
}

async function rawPathTests(mode, height) {
  const assets = [], page = await openPage(mode, assets, {eyeMatch:true});
  await page.setViewportSize({ width: 402, height });
  if (mode === 'raw') await homeIntro(page);
  await camera(page);
  assert.ok(await page.isHidden('#brand-intro'));
  assert.equal(await page.getByRole('button', { name: '美顏', exact: true }).count(), 0);
  await openBeauty(page);
  await checkBeautyMode(page);
  assert.ok(await page.isHidden('#compare'));
  assert.ok(await page.isHidden('#copy-diagnostics'));
  assert.deepEqual(assets, []);
  if (mode === 'missing') {
    await page.fill('#beauty-slider','37');
    await page.locator('#beauty-status').filter({ hasText:/失敗.*原始/ }).waitFor();
    assert.ok(assets.some(path => path.endsWith('.task')));
    assert.equal(await sliderValue(page),'0');
    assert.equal(await page.locator('#beauty-panel .enabled').count(), 0);
    assert.ok(await page.isHidden('#compare'));
    await checkBeautyMode(page);
  }
  await finishBeauty(page);
  if (mode === 'missing') assert.ok(await page.isVisible('#beauty-status'));
  assert.equal(await page.locator('#camera canvas').count(), 0);
  assert.ok(await page.isVisible('#preview'));
  assert.equal(await page.evaluate(() => log.requests.length), 1);
  await recording(page, 1);
  assert.ok(await page.isHidden('#beauty-panel'));
  assert.ok(await page.isDisabled('#beauty-slider'));
  assert.ok(await page.isHidden('#beauty-lock'));
  await layoutCheck(page, beautyLayout);
  await page.waitForFunction(() => document.querySelector('#elapsed').textContent === '00:01');
  await page.tap('#rec');
  await page.locator('#result').waitFor();
  assert.ok(await page.isHidden('#brand-intro'));
  assert.ok(await page.evaluate(() => log.blob.size > 0 && !log.capture));
  if (mode === 'missing') {
    const requests = assets.length;
    await page.reload();
    await camera(page);
    assert.equal(assets.length, requests);
  } else {
    assert.deepEqual(assets, []);
    assert.equal(await page.evaluate(() => log.webgl), 0);
  }
  await page.context().close();
  console.log('通過：原始串流、鎖定切換', mode, height);
}

async function beautyRecording(height, effect = '美膚') {
  const assets = [], page = await openPage('beauty', assets, {eyeMatch:true});
  await page.setViewportSize({ width:402, height });
  await page.fill('#title', 'A');
  await page.fill('#script', '〇。'.repeat(100));
  await page.tap('#new');
  await camera(page);
  await openBeauty(page);
  assert.deepEqual(await page.locator('#beauty-grid button').allTextContents(),
    ['美膚','大眼','眉毛','蘋果肌','法令紋','抬頭紋','尖下巴','大小眼']);
  await choice(page,effect).tap();
  assert.deepEqual(assets, []);
  const enabledAt = await page.evaluate(() => performance.now());
  await page.fill('#beauty-slider','37');
  await page.getByText('美顏載入中', { exact:true }).waitFor();
  assert.ok(await page.isDisabled('#rec'));
  await page.locator('#beauty-view').waitFor({ timeout:30000 });
  for (const suffix of ['pipeline.mjs','.task','.wasm']) assert.ok(assets.some(path => path.endsWith(suffix)), suffix);
  assert.ok(await page.locator('#beauty-view').evaluate(canvas => {
    const video = document.querySelector('#preview'), style = getComputedStyle(canvas);
    return canvas.width === video.videoWidth && canvas.height === video.videoHeight &&
      style.objectFit === 'cover' && new DOMMatrix(style.transform).a === -1;
  }));
  assert.ok(await page.isVisible('#compare'));
  assert.ok(await page.isHidden('#diagnostics'));
  await setEffect(page,effect,70);
  await setEffect(page,'大小眼',100);
  await setEffect(page,effect,0);
  await choice(page,'大小眼').tap();
  assert.match(await page.innerText('#beauty-caption'), /左右以本人為準\s*另一隻眼不會動/);
  await checkBeautyMode(page,true);
  await setEffect(page,effect,37);
  await setEffect(page,'大小眼',0);
  await choice(page,effect).tap();
  assert.deepEqual(await page.locator('#beauty-grid .enabled').allTextContents(),[effect]);
  await checkBeautyMode(page,true);
  await finishBeauty(page);
  await checkPreview(page);
  await page.getByText('找不到臉，美顏暫停').waitFor();
  assert.ok(await page.evaluate(start => performance.now() - start >= 2000, enabledAt));
  await layoutCheck(page, '#beauty-status, #progress, #camera button');
  await page.tap('#next');
  assert.match(await page.textContent('#progress'), /第 1 篇.*A/);
  assert.equal(await offset(page), 0);
  await recording(page, 1, false);
  assert.ok(await page.isDisabled('#beauty-slider'));
  assert.ok(await page.isHidden('#beauty-lock'));
  await checkControls(page, '錄影');
  await quickSteps(page,6);
  await checkSpeed(page,300);
  await page.waitForFunction(() => new DOMMatrix(getComputedStyle(document.querySelector('#copy')).transform).m42 < -3);
  await page.tap('#prompter');
  const before = await offset(page);
  await page.tap('#back');
  assert.ok(await offset(page) <= before);
  assert.ok(await page.evaluate(() => log.requests.length === 1 && log.recorder.state === 'recording'
    && log.recorder.stream.getVideoTracks()[0] === log.capture.track));
  await page.tap('#rec');
  await page.locator('#result').waitFor();
  await page.locator('#playback').evaluate(async v => { v.muted = true; await v.play(); });
  await page.waitForFunction(() => document.querySelector('#playback').currentTime > 0);
  assert.ok(await page.evaluate(() => log.blob.size > 0 && log.capture.track.readyState === 'ended' &&
    log.stream.getTracks().every(track => track.readyState === 'ended')));
  const [download] = await Promise.all([page.waitForEvent('download'), page.tap('#save-download')]);
  assert.match(download.suggestedFilename(), /^A-\d{8}-\d{4}\.(mp4|webm)$/);
  assert.equal((await libraryData(page))[0].recordCount, 1);
  assert.ok(await page.isVisible('#shoot-next'));
  await page.context().close();
  console.log('通過：美顏預覽、錄影、提詞、路徑鎖定、回放與記錄', effect, height);
}

async function eyeMatchTapToggle() {
  const assets = [], page = await openPage('beauty',assets);
  await page.setViewportSize({width:402,height:660});
  const beauty = page.locator('#beauty-tab');
  const grid = page.locator('#beauty-grid button');
  const flag = () => page.evaluate(() => localStorage.getItem('tp.showEyeMatch'));
  const tap = async n => { for (let i=0; i<n; i++) await beauty.tap(); };
  const seven = features.slice(0,7);
  const status = page.locator('#beauty-status');
  await camera(page);
  await page.tap('#settings');
  assert.deepEqual(await grid.allTextContents(),seven);
  await tap(1);
  assert.ok(await page.isVisible('#beauty-panel'));
  await tap(3);
  assert.equal(await flag(),null);
  assert.deepEqual(await grid.allTextContents(),seven);
  assert.ok(await status.isHidden());
  await tap(1);
  assert.equal(await flag(),'1','第五次點擊應立即解鎖大小眼');
  assert.equal(await status.innerText(),'已開啟大小眼');
  await checkBeautyMode(page);

  await page.reload();
  await camera(page);
  await page.tap('#settings');
  assert.equal(await flag(),'1');
  assert.deepEqual(await grid.allTextContents(),features);
  await choice(page,'大小眼').tap();
  await tap(5);
  assert.equal(await flag(),null);
  assert.equal(await status.innerText(),'已關閉大小眼');
  assert.deepEqual(await grid.allTextContents(),seven);
  assert.equal(await page.innerText('#beauty-grid [aria-pressed=true]'),'美膚');
  for (const id of ['beauty-scope','beauty-caption','eye-notice','recalibrate']) {
    assert.ok(await page.isHidden('#'+id),id);
  }
  await checkBeautyMode(page,false,seven);
  assert.deepEqual(assets,[],'單純解鎖不應載入美顏模組');

  await tab(page,'提詞').tap();
  for (const key of ['Enter','Space']) {
    for (let i=0; i<5; i++) await beauty.press(key);
    assert.ok(await page.isVisible('#beauty-panel'));
    assert.equal(await flag(),null);
  }
  await tap(4);
  await page.waitForTimeout(2600);
  await tap(1);
  assert.equal(await flag(),null,'超過 2.5 秒的點擊不能累計');
  assert.ok(await status.isHidden());
  await tap(4);
  assert.equal(await flag(),'1');
  await setEffect(page,'大小眼',45);
  await page.locator('#beauty-view').waitFor();
  // Send one burst without waiting for a new layout check between GPU frames.
  await beauty.click({clickCount:5});
  assert.equal(await flag(),null);
  assert.equal(await status.innerText(),'已關閉大小眼');
  assert.ok(await choice(page,'大小眼').isVisible());
  assert.equal(await sliderValue(page),'45');
  assert.equal((await beautyValues(page)).match,45);
  await slide(page,0);
  assert.ok(await choice(page,'大小眼').isVisible());
  await page.reload();
  assert.deepEqual(await grid.allTextContents(),seven);
  await page.context().close();
  console.log('通過：美顏五連點即時開關大小眼、重載記憶、逾時、鍵盤、零強度退回美膚與保留已啟用項目');
}

async function eyeMatchWhileFilming() {
  const page = await openPage('raw');
  await camera(page);
  await page.tap('#rec');
  // The real drawer is hidden. Send pointer clicks directly to exercise the phase guard.
  for (const state of ['倒數','錄影']) {
    if (state==='倒數') assert.ok(await page.isVisible('#countdown'));
    else await page.waitForFunction(() => log.recorder?.state === 'recording');
    await page.locator('#beauty-tab').evaluate(button => {
      for (let i=0; i<5; i++) button.dispatchEvent(new PointerEvent('click',{detail:1,pointerType:'touch',bubbles:true}));
    });
    assert.equal(await page.evaluate(() => localStorage.getItem('tp.showEyeMatch')),null,state);
    assert.deepEqual(await page.locator('#beauty-grid button').allTextContents(),features.slice(0,7),state);
    // Synthetic clicks open the drawer as any tab click does. Close it so the take can finish.
    await page.evaluate(() => drawer(false));
  }
  await page.waitForFunction(() => document.querySelector('#elapsed').textContent === '00:01');
  await page.tap('#rec');
  await page.locator('#result').waitFor();
  await page.context().close();
  console.log('通過：倒數和錄影中五連點不會切換大小眼');
}

async function eyeMatchVisibility() {
  const assets = [], page = await openPage('beauty',assets);
  const base = page.url();
  const seven = features.slice(0,7);
  const flag = () => page.evaluate(() => localStorage.getItem('tp.showEyeMatch'));
  const calibration = JSON.stringify({right:{version:5,count:18,size:1.1,baseline:.24}});
  const saved = () => page.evaluate(() => localStorage.getItem('tp.eyeMatch'));
  async function checkPanel(expected) {
    await camera(page);
    await openBeauty(page);
    await checkBeautyMode(page,false,expected);
    assert.equal(await page.innerText('#beauty-grid [aria-pressed=true]'),'美膚');
    for (const id of ['beauty-scope','beauty-caption','eye-notice','recalibrate']) {
      assert.ok(await page.isHidden('#'+id),id);
    }
    assert.equal(await page.evaluate(() => log.webgl),0);
  }
  await checkPanel(seven);
  await page.evaluate(data => localStorage.setItem('tp.eyeMatch',data),calibration);
  await page.goto(base+'&eyematch=1');
  assert.equal(await flag(),'1');
  await checkPanel(features);
  await page.goto(base);
  assert.equal(await flag(),'1');
  await checkPanel(features);
  await page.goto(base+'&eyematch=0');
  assert.equal(await flag(),null);
  await checkPanel(seven);
  assert.equal(await saved(),calibration);
  assert.deepEqual(assets,[]);

  // A previously enabled effect stays reachable even after removing the flag.
  await page.evaluate(() => {
    localStorage.setItem('tp.showEyeMatch','1');
    localStorage.setItem('tp.beauty',JSON.stringify({match:2}));
  });
  await page.reload();
  assert.equal(await flag(),null);
  assert.equal((await beautyValues(page)).match,100);
  await camera(page);
  await openBeauty(page);
  await checkBeautyMode(page,true);
  await choice(page,'大小眼').tap();
  assert.equal(await sliderValue(page),'100');
  assert.ok(await choice(page,'補右眼').isVisible());
  assert.ok(await page.isVisible('#recalibrate'));
  await slide(page,0);
  assert.equal((await beautyValues(page)).match,0);
  await checkBeautyMode(page);
  await finishBeauty(page);
  await openBeauty(page);
  assert.ok(await choice(page,'大小眼').isVisible());
  await page.goto(base);
  await checkPanel(seven);
  assert.equal(await saved(),calibration);
  await page.context().close();
  console.log('通過：大小眼預設隱藏、網址解鎖、保留已用項目與校正、歸零後下次載入隱藏');
}

async function eyeCalibration() {
  const page = await openPage('debug', [], {eyeMatch:true});
  await page.evaluate(() => localStorage.setItem('tp.eyeMatch',
    JSON.stringify({right:{version:4,size:1.1,open:1.2,count:20,baseline:.25,
      upper:Array(5).fill(1.2),lower:Array(5).fill(1.6),tilt:.7}})));
  // Return synthetic coordinates at camera speed, independent of software GPU startup.
  // The other recording tests use the real worker and model.
  await page.addInitScript(() => {
    window.Worker = class {
      postMessage({image,delegate}) {
        if (!image) return this.onmessage({data:{delegate}});
        image.close();
        if (!window.widths) return this.onmessage({data:{points:null}});
        const { videoWidth:w, videoHeight:h } = document.querySelector('#preview');
        const points = Array.from({length:478}, () => ({x:.5,y:.5}));
        points[168] = {x:.5,y:.4};
        points[234] = {x:.2,y:.5};
        points[454] = {x:.8,y:.5};
        function eye([a,b,u,d],x,width) {
          // Right eye projects to 80% of its width, with the other 60% along z.
          const half = width/2/w, projected = a===33 ? .8*half : half;
          const depth = a===33 ? .6*half : 0;
          points[a] = { x:x-projected, y:.4, z:depth };
          points[b] = { x:x+projected, y:.4, z:-depth };
          points[u] = {x,y:.4-.12*width/h};
          points[d] = {x,y:.4+.12*width/h};
        }
        eye([33,133,159,145],.35,widths[0]);
        eye([362,263,386,374],.65,widths[1]);
        this.onmessage({data:{points}});
      }
      terminate() {}
    };
  });
  await page.reload();
  const saved = () => page.evaluate(() => JSON.parse(localStorage.getItem('tp.eyeMatch')));
  const measuring = page.getByText('請正對鏡頭 2 秒，正在量兩眼大小', { exact:true });
  const done = page.getByText('已校正', { exact:true });
  const caption = async text => {
    await page.getByText(text,{exact:true}).waitFor({timeout:7500});
    assert.ok(await page.locator('#beauty-caption').evaluate(el =>
      el.scrollWidth<=el.clientWidth && el.clientHeight<=parseFloat(getComputedStyle(el).lineHeight)));
  };
  const retry = choice(page,'重新校正');
  await camera(page);
  await openBeauty(page);
  await choice(page,'大小眼').tap();
  assert.ok(await retry.isVisible() && await retry.isDisabled());
  assert.equal(await sliderValue(page),'0');
  await choice(page,'補左眼').tap();
  assert.ok(await choice(page,'補右眼').isVisible());
  assert.ok(await measuring.isHidden());
  assert.equal(await page.evaluate(() => log.webgl),0);
  await page.evaluate(() => window.widths=[80,100]);
  await slide(page,100);
  await measuring.waitFor();
  await caption('已校正：放大 20%、上眼皮提高 52%');
  const {right} = await saved();
  assert.deepEqual(Object.keys(right).sort(),['baseline','count','size','version']);
  assert.equal(right.version,5);
  assert.ok(Math.abs(right.size-1.2)<.001 && right.count>=12);
  assert.ok(Math.abs(right.baseline-.24)<.001);
  for (const height of [660,874]) {
    await page.setViewportSize({width:402,height});
    await checkBeautyMode(page,true);
    assert.ok(await retry.isVisible());
    assert.ok(await page.locator('#drawer').evaluate(el => el.scrollHeight<=el.clientHeight));
  }
  await slide(page,50);
  await caption('已校正：放大 10%、上眼皮提高 26%');
  await setEffect(page,'大眼',30);
  await page.tap('#beauty-scope');
  await page.tap('#beauty-scope');
  await slide(page,60);
  await finishBeauty(page);
  await page.tap('#copy-diagnostics');
  const half = await page.evaluate(() => log.clipboard);
  assert.match(half,/大小眼強度: 50/);
  assert.match(half,/套用 size: 1\.265/);
  assert.match(half,/基準睜開比: 0\.240/);
  assert.match(half,/上眼瞼倍率: 1\.300, 1\.300, 1\.290, 1\.250, 1\.150/);
  assert.match(half,/下眼瞼倍率: 1\.100(, 1\.100){4}/);
  assert.doesNotMatch(half,/固定 open|眼型傾斜角|眼瞼取樣|眼型差異過大/);
  assert.match(half,/左眼倍率: 1\.075/);
  assert.match(half,/右眼倍率: 1\.265/); // 1.10 × 1.15
  await page.reload();
  await camera(page);
  await page.tap('#copy-diagnostics');
  const text = await page.evaluate(() => log.clipboard);
  assert.match(text,/校正狀態: 已校正/);
  assert.match(text,/基準睜開比: 0\.240/);
  assert.match(text,/套用 size: —/); // No face since reload.
  assert.ok(text.includes('校正樣本數: '+right.count));
  assert.ok(await measuring.isHidden());
  await openBeauty(page);
  await choice(page,'大小眼').tap();
  await caption('已校正：放大 10%、上眼皮提高 26%');
  await page.evaluate(() => window.widths=[100,90]);
  await choice(page,'補右眼').tap();
  await measuring.waitFor();
  await finishBeauty(page);
  await done.waitFor();
  const both = await saved();
  assert.deepEqual(both.right,right);
  assert.equal(both.left.version,5);
  assert.ok(Math.abs(both.left.size-100/90)<.001);
  await page.tap('#settings');
  await caption('已校正：放大 6%、上眼皮提高 26%');
  await choice(page,'補左眼').tap();
  await caption('已校正：放大 10%、上眼皮提高 26%');
  await page.evaluate(() => window.widths=[90,100]);
  await retry.tap();
  await measuring.waitFor();
  await caption('已校正：放大 6%、上眼皮提高 26%');
  const updated = await saved();
  assert.ok(Math.abs(updated.right.size-100/90)<.001);
  assert.ok(Math.abs(updated.right.baseline-.24)<.001);
  assert.deepEqual(updated.left,both.left);
  await page.evaluate(() => window.widths=[100,100]);
  await retry.tap();
  await measuring.waitFor();
  await caption('已校正：放大 0%、上眼皮提高 26%');
  await slide(page,70);
  await caption('已校正：放大 0%、上眼皮提高 36%');
  assert.doesNotMatch(await page.locator('#drawer').innerText(),/沒有調整|眼型差異過大/);
  await page.evaluate(() => window.widths=null);
  await retry.tap();
  await measuring.waitFor();
  await page.getByText(/未能校正/).waitFor({timeout:8500});
  // Both the long calibration failure and the missing-face notice must fit.
  assert.ok(await page.isVisible('#beauty-status'));
  for (const height of [660,874]) {
    await page.setViewportSize({width:402,height});
    await checkBeautyMode(page,true);
  }
  assert.ok(!(await saved()).right);
  assert.deepEqual((await saved()).left,both.left);
  await slide(page,0);
  assert.ok(await retry.isDisabled() && await page.isHidden('#eye-notice'));
  await page.context().close();
  console.log('通過：校正提示、兩側分存、重新載入、手動重測、無有效樣本與兩種面板高度');
}


async function beautySliders() {
  const assets = [], page = await openPage('beauty',assets,{eyeMatch:true});
  await page.setViewportSize({width:402,height:660});
  const stored = () => beautyValues(page);
  const dot = label => choice(page,label).evaluate(b => {
    const mark = getComputedStyle(b,'::after');
    return mark.content!=='none' && mark.visibility==='visible' && parseFloat(mark.width)>0 &&
      mark.opacity!=='0' && mark.display!=='none';
  });
  await page.fill('#script','〇。'.repeat(80));
  await camera(page);
  await openBeauty(page);
  await checkBeautyMode(page);
  assert.equal(await dot('美膚'),false);
  await slide(page,37);
  assert.equal((await stored()).smooth,37);
  assert.ok(await dot('美膚'));
  await page.locator('#beauty-view').waitFor();
  const canvas = await page.locator('#beauty-view').elementHandle();
  const requests = assets.length;
  const bar = await page.locator('#beauty-slider').boundingBox();
  await page.mouse.move(bar.x+bar.width*.38,bar.y+bar.height/2);
  await page.mouse.down();
  await page.mouse.move(bar.x+bar.width*.85,bar.y+bar.height/2,{steps:12});
  assert.ok((await stored()).smooth>70,'放開前就應套用拖動中的數值');
  await page.mouse.up();
  await slide(page,97);
  for (const [button,value] of [['plus',100],['minus',95],['plus',100]]) {
    await page.tap('#beauty-'+button);
    assert.equal(await sliderValue(page),String(value));
  }
  await slide(page,37);
  assert.equal(assets.length,requests);
  assert.equal(assets.filter(s=>s.endsWith('.task')).length,1);
  assert.ok(await canvas.evaluate(c=>c===document.querySelector('#beauty-view')));
  await finishBeauty(page);
  await page.reload();
  await camera(page);
  await openBeauty(page);
  assert.equal(await sliderValue(page),'37');
  await slide(page,20);
  await tab(page,'提詞').tap();
  await checkPreview(page);
  await page.tap('#speed-plus');
  await dragUp(page,120);
  const start = await offset(page), rate = await speed(page);
  assert.ok(start>100);
  const initial = await stored();
  assert.equal(initial.smooth,20);
  await tab(page,'美顏').tap();
  await slide(page,80);
  await setEffect(page,'大眼',30);
  assert.equal(await page.textContent('#beauty-scope'),'兩眼');
  await choice(page,'兩眼').tap();
  assert.equal(await page.textContent('#beauty-scope'),'左眼');
  await choice(page,'左眼').tap();
  assert.equal(await page.textContent('#beauty-scope'),'右眼');
  await slide(page,60);
  const split = await stored();
  assert.deepEqual([split.eyeLeft,split.eyeRight],[30,60]);
  await checkBeautyMode(page,true);
  await slide(page,0);
  assert.ok(await dot('大眼'));
  await choice(page,'右眼').tap();
  await slide(page,10);
  const linked = await stored();
  assert.deepEqual([linked.eyeLeft,linked.eyeRight],[10,10]);
  await choice(page,'大小眼').tap();
  await page.tap('#beauty-scope');
  await slide(page,50);
  await page.getByRole('button',{name:'取消',exact:true}).tap();
  assert.ok(await page.isHidden('#drawer'));
  assert.deepEqual(await stored(),initial);
  assert.equal(await offset(page),start);
  assert.equal(await speed(page),rate);
  await checkPreview(page);
  await openBeauty(page);
  await setEffect(page,'美膚',80);
  await finishBeauty(page);
  assert.equal((await stored()).smooth,80);
  await openBeauty(page);
  await slide(page,3);
  await page.tap('#beauty-minus');
  assert.equal((await stored()).smooth,0);
  assert.ok(await page.isHidden('#compare'));
  assert.equal(await page.locator('#beauty-view').count(),0);
  await page.tap('#beauty-cancel');
  await page.locator('#beauty-view').waitFor();
  assert.equal((await stored()).smooth,80);
  await page.context().close();
  console.log('通過：滑桿即時調整、加減與上下限、原管線重用、左右眼、取消及跨路徑還原');
}

async function beautyMigration() {
  const assets = [], page = await openPage('raw',assets);
  async function load(raw) {
    await page.evaluate(s=>localStorage.setItem('tp.beauty',s),raw);
    await page.reload();
  }
  await load('{"smooth":1,"eye":2,"match":2}');
  const migrated = await beautyValues(page);
  assert.deepEqual([migrated.version,migrated.smooth,migrated.eyeLeft,migrated.eyeRight,migrated.side,migrated.match],
    [2,40,40,40,'right',100]);
  await load('{"smooth":2,"eye":1,"brow":1,"cheek":2,"folds":1,"forehead":2,"chin":1,"match":1}');
  const other = await beautyValues(page);
  assert.deepEqual([other.smooth,other.eyeLeft,other.eyeRight,other.brow,other.cheek,other.folds,other.forehead,other.chin,other.match,other.side],
    [70,20,20,50,100,60,100,30,100,'left']);
  for (const bad of ['{','null','{"smooth":1,"eye":99}','{"version":9,"smooth":1}',
    JSON.stringify({...migrated,chin:-1}), JSON.stringify({...migrated,match:'100'}),
    JSON.stringify({...migrated,eyeScope:['left']})]) {
    await load(bad);
    await camera(page);
    await openBeauty(page);
    assert.equal(await page.locator('#beauty-grid .enabled').count(),0);
    assert.equal(await page.evaluate(()=>log.webgl),0);
  }
  assert.deepEqual(assets,[]);
  await page.context().close();
  console.log('通過：舊版強度與方向轉換、無效設定全關且零載入');
}

async function beautySettings() {
  const page = await openPage('debug', [], {eyeMatch:true});
  await page.evaluate(() => localStorage.setItem('tp.beauty', JSON.stringify({ chin:2 })));
  await page.addInitScript(() => {
    const post = Worker.prototype.postMessage;
    window.images = 0;
    Worker.prototype.postMessage = function(data, ...args) {
      if (data.image) images++;
      return post.call(this, data, ...args);
    };
  });
  await page.reload();
  await camera(page);
  await page.tap('#copy-diagnostics');
  assert.match(await page.evaluate(() => log.clipboard), /^下巴: 60$/m);
  await openBeauty(page);
  await choice(page,'尖下巴').tap();
  assert.equal(await sliderValue(page),'60');
  const effects = ['美膚','大眼','眉毛','蘋果肌','法令紋','抬頭紋','尖下巴'];
  for (const [side,values] of [['補左眼',[40,20,50,50,60,60,30]], ['補右眼',[70,40,100,100,100,100,60]]]) {
    for (const [i,effect] of effects.entries()) await setEffect(page,effect,values[i]);
    assert.equal((await beautyValues(page)).brow,values[2]);
    await choice(page,'大小眼').tap();
    if (await page.textContent('#beauty-scope')!==side) await page.tap('#beauty-scope');
    await slide(page,100);
    await finishBeauty(page);
    await page.tap('#copy-diagnostics');
    const text = await page.evaluate(() => log.clipboard);
    // The shared diagnostic field keeps its original name.
    effects.forEach((effect,i) => assert.match(text, new RegExp('^' + (effect === '尖下巴' ? '下巴' : effect) + ': ' + values[i] + '$','m')));
    assert.ok(text.includes('大小眼: ' + side));
    await page.reload();
    await camera(page);
    await page.locator('#beauty-view').waitFor();
    await openBeauty(page);
    for (const [i,name] of features.entries()) {
      await choice(page,name).tap();
      assert.equal(await sliderValue(page),String(values[i] ?? 100));
    }
    assert.equal(await page.textContent('#beauty-scope'),side);
  }
  await page.waitForFunction(() => images >= 2);
  await page.hover('#compare');
  await page.mouse.down();
  const held = await page.evaluate(() => images);
  assert.ok(await page.isVisible('#compare') && await page.isHidden('#beauty-done'));
  assert.ok(await page.isHidden('#beauty-grid') && await page.isHidden('#prompter'));
  await page.waitForTimeout(400);
  assert.equal(await page.evaluate(() => images), held, '原圖對照期間仍在推論');
  await page.mouse.up();
  assert.ok(await page.isVisible('#beauty-done') && await page.isVisible('#beauty-grid'));
  await page.waitForFunction(n => images > n, held);
  for (const effect of features) await setEffect(page,effect,0);
  assert.equal((await beautyValues(page)).brow,0);
  assert.ok(await page.isHidden('#compare'));
  assert.equal(await page.locator('#camera canvas').count(),0);
  assert.ok(await page.evaluate(() => document.querySelector('#preview').srcObject === log.stream &&
    log.stream.getTracks().every(t => t.readyState === 'live')));
  await page.context().close();
  console.log('通過：七項強度、大小眼、設定還原、原圖對照、診斷與關閉釋放');
}
async function beautyInterruptions() {
  const assets = [], page = await openPage('beauty', assets, {eyeMatch:true});
  await page.setViewportSize({ width:402, height:660 });
  await camera(page);
  await openBeauty(page);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route('**/*.task', async route => { await gate; await route.continue(); }, { times:1 });
  const pending = page.waitForRequest('**/*.task');
  await slide(page,40);
  await pending;
  assert.ok(await page.getByText('美顏載入中', { exact:true }).isVisible());
  await checkBeautyMode(page);
  await finishBeauty(page);
  assert.ok(await page.getByText('美顏載入中', { exact:true }).isVisible());
  await page.tap('#settings');
  await slide(page,0);
  release();
  await finishBeauty(page);
  await recording(page,1);
  assert.ok(!assets.some(path => path.endsWith('worker.mjs')), '關閉後仍啟動推論');
  assert.equal(await page.locator('#camera canvas').count(), 0);
  await page.waitForTimeout(500);
  await page.tap('#rec');
  await page.locator('#result').waitFor();
  await page.tap('#retake');
  await page.tap('#confirm-retake');
  await page.locator('#rec:enabled').waitFor();
  await openBeauty(page);
  await slide(page,70);
  await page.locator('#beauty-view').waitFor({ timeout:30000 });
  await page.evaluate(() => {
    HTMLCanvasElement.prototype.captureStream = () => { throw Error('capture'); };
  });
  await finishBeauty(page);
  await page.tap('#rec');
  await page.locator('#beauty-status').filter({ hasText:/失敗.*原始/ }).waitFor();
  assert.ok(await page.isEnabled('#rec'));
  assert.equal(await page.locator('#camera canvas').count(), 0);
  await layoutCheck(page, beautyLayout);
  await page.tap('#rec');
  await page.waitForFunction(() => log.recorder.state === 'recording');
  assert.ok(await page.evaluate(() => log.raw && log.requests.length === 2));
  await page.tap('#rec');
  await page.context().close();
  console.log('通過：取消未完成的美顏載入、畫布錄影啟動失敗後用原始串流重試');
}
async function mobileTests(height) {
  const page = await openPage('queue');
  await page.setViewportSize({ width: 402, height });
  const cue = '【◇ **〇**！】';
  const text = ['〇。', cue, '◇'.repeat(29) + '。', '〇【◇】', '〇'.repeat(44)].join('\n');
  await page.locator('#import-file').setInputFiles(upload('A.md', text));
  await page.locator('#notice').filter({ hasText: /已匯入/ }).waitFor();
  await layoutCheck(page,homeLayout);
  assert.equal(await page.inputValue('#script'), text);
  const title = 'A<>:"/\\|?*' + '◇'.repeat(45);
  await page.fill('#title', title);
  assert.match(await page.textContent('#count'), /80 字.*20 秒/);
  assert.match(await page.textContent(current), /80 字/);
  await layoutCheck(page, '#home button, #pending, #title, #script, #local, #cue-help');
  await page.evaluate(() => { log.denyCopy = true; });
  await page.tap('#copy-log');
  await layoutCheck(page, 'dialog[open] textarea, dialog[open] button');
  await page.locator('dialog[open] button').tap();
  await camera(page);
  assert.equal(await page.locator('#copy .cue').count(), 1);
  assert.equal(await page.textContent('#copy .cue'), cue);
  assert.ok(await page.locator('.cue').evaluate(el => {
    const tag = getComputedStyle(el), body = getComputedStyle(el.previousElementSibling);
    return parseFloat(tag.fontSize) < parseFloat(body.fontSize) && tag.backgroundColor !== body.backgroundColor;
  }));
  assert.ok(await page.locator('#progress').evaluate(el =>
    el.scrollWidth > el.clientWidth && getComputedStyle(el).textOverflow === 'ellipsis'));
  const [top, next] = await page.locator('#copy .cue').evaluate(el => {
    const origin = el.parentElement.getBoundingClientRect().top;
    return [el.getBoundingClientRect().top - origin, el.nextElementSibling.getBoundingClientRect().top - origin];
  });
  await dragUp(page, Math.ceil(top + 6));
  await page.tap('#back');
  assert.equal(await offset(page), 0);
  await dragUp(page, Math.ceil(next + 50));
  await page.tap('#back');
  assert.ok(Math.abs(await offset(page) - next) < 1);
  await page.evaluate(() => document.documentElement.style.setProperty('--bottom','34px'));
  await page.locator('#progress').waitFor({ state:'hidden', timeout:2500 });
  const quickPosition = await checkControls(page, '待機');
  for (const [steps, rate] of [[-4,200],[4,240],[6,300],[-9,210]]) {
    await quickSteps(page,steps);
    await checkSpeed(page,rate);
  }
  await page.tap('#settings');
  await page.tap('#speed-plus');
  await checkSpeed(page,220);
  assert.doesNotMatch(await page.textContent('#drawer'), /常用速度/);
  await layoutCheck(page, cameraLayout);
  await page.tap('#rec');
  await page.locator('#countdown').waitFor();
  await checkControls(page, '倒數', quickPosition);
  await page.tap('#quick-minus');
  await checkSpeed(page,210);
  await page.waitForFunction(() => log.recorder?.state === 'recording');
  await checkControls(page, '錄影', quickPosition);
  const jump = await page.locator('#quick-minus').evaluate(button => {
    const y = () => document.querySelector('#copy').getBoundingClientRect().top;
    const before = y();
    button.click();
    return Math.abs(y() - before);
  });
  assert.ok(jump < 0.01, '切換速度當下位置跳動');
  await checkSpeed(page,200);
  await measure(page, 200, 80);
  await page.tap('#quick-plus');
  await checkSpeed(page,210);
  await page.tap('#prompter');
  assert.equal(await page.getAttribute('#prompter', 'aria-pressed'), 'true');
  await quickSteps(page,3);
  await checkSpeed(page,240);
  await checkControls(page, '暫停提詞', quickPosition);
  await page.tap('#rec');
  await Promise.all([page.waitForEvent('download'), page.tap('#save-download')]);
  const name = await page.getAttribute('#save-download', 'download');
  assert.match(name, /^A◇{39}-\d{8}-\d{4}\.(mp4|webm)$/);
  assert.ok(await page.isVisible('#shoot-next'));
  await layoutCheck(page, '#actions > *, #playback, #result header');
  await page.tap('#shoot-next');
  await page.locator('#rec:enabled').waitFor();
  assert.equal(await offset(page), 0);
  for (const id of ['to-script','back','rec','next','settings']) assert.ok(await page.isVisible('#' + id));
  assert.ok(await page.isHidden('#elapsed'));
  await page.context().close();
  console.log('通過：402×' + height + ' 版面、導演提示、字數、退句、快速調速與稿名清理');
}
async function editor(page, count, title, text) {
  assert.equal(await page.locator(items).count(), count);
  assert.equal(await page.locator(current).count(), 1);
  const card = await page.textContent(current);
  assert.ok(card.includes(title), card);
  assert.ok(card.includes(Array.from(text.replace(/\s/g, '')).length + ' 字'), card);
  assert.equal(await page.inputValue('#title'), title);
  assert.equal(await page.inputValue('#script'), text);
}


const githubRepo = 'https://api.github.com/repos/octo-demo/scripts';
const githubRoot = githubRepo+'/contents';
const githubBlob = sha => githubRepo+'/git/blobs/'+sha;
const githubFile = (name,sha,size=20) => ({type:'file',name,sha,size});
async function githubPage() {
  const page = await openPage('github');
  const calls = [], messages = [];
  const mock = { listing:[], cachedContents:{}, blobs:{}, calls, messages, page };
  page.on('console', m => messages.push(m.text()));
  await page.route('https://api.github.com/**',async route => {
    const req = route.request(), headers = await req.allHeaders();
    const key = decodeURIComponent(new URL(req.url()).pathname.split('/').at(-1));
    const raw = headers.accept === 'application/vnd.github.raw+json';
    calls.push({url:req.url(),method:req.method(),headers});
    if (mock.pause) await mock.pause;
    const files = req.url().startsWith(githubRepo+'/git/blobs/') ? mock.blobs : mock.cachedContents;
    const data = raw ? files[key] ?? 404 : mock.listing;
    if (data === 'offline') return route.abort('internetdisconnected');
    const options = {headers:{'access-control-allow-origin':'*'}};
    if (typeof data === 'number') return route.fulfill({...options,status:data,body:'ignored'});
    return route.fulfill({...options,...(raw || typeof data==='string' ? {body:data ?? ''} : {json:data})});
  });
  mock.status = re => page.locator('#github-status').filter({hasText:re}).waitFor();
  mock.save = async (source,token='') => {
    if (await page.isHidden('#github-source')) await page.tap('#github summary');
    await page.fill('#github-source',source);
    await page.fill('#github-token',token);
    await page.getByRole('button',{name:'儲存並同步'}).tap();
  };
  return mock;
}

async function githubStaleContent() {
  const mock = await githubPage();
  const {page,calls,status,save} = mock;
  const oldSha = '55555555', newSha = '66666666';
  mock.listing = [githubFile('A.md',oldSha)];
  mock.cachedContents['A.md'] = '舊稿 v5';
  mock.blobs = {[oldSha]:'舊稿 v5',[newSha]:'新稿 v6'};
  await save('octo-demo/scripts');
  await status(/已同步 1 篇/);
  const [first] = await libraryData(page);
  assert.equal(first.sha,oldSha);
  assert.equal(first.text,'舊稿 v5');

  // The directory has advanced while the cached contents/A.md still serves v5.
  mock.listing = [githubFile('A.md',newSha)];
  await page.tap('#sync');
  await status(/已同步 1 篇/);
  const [updated] = await libraryData(page);
  assert.equal(updated.id,first.id);
  assert.equal(updated.sha,newSha);
  assert.equal(updated.text,'新稿 v6','清單已是 v6，手機應存入「新稿 v6」，實際存入「'+updated.text+'」');
  await editor(page,1,'A','新稿 v6');

  await page.tap('#sync');
  await status(/已同步 1 篇/);
  assert.deepEqual(calls.map(c=>c.url),[githubRoot,githubBlob(oldSha),githubRoot,githubBlob(newSha),githubRoot]);
  assert.deepEqual(await libraryData(page),[updated]);
  await page.context().close();
  console.log('通過：單檔快取落後時仍依清單 SHA 取得新版，同版本不重抓');
}

async function githubForeground() {
  const mock = await githubPage();
  const {page,calls,status,save} = mock;
  const start = Date.now()-180000;
  await page.clock.setFixedTime(start);
  await save('octo-demo/scripts');
  await status(/已同步 0 篇/);
  mock.listing = [githubFile('A.md','a1')];
  mock.blobs.a1 = '甲';
  await visibility(page,'hidden');
  await page.clock.setFixedTime(start+61000);
  assert.equal(calls.length,1);
  await visibility(page,'visible');
  await status(/已同步 1 篇/);
  assert.deepEqual(calls.map(c=>c.url),[githubRoot,githubRoot,githubBlob('a1')]);
  await visibility(page,'hidden');
  await page.clock.setFixedTime(start+120000);
  await visibility(page,'visible');
  await camera(page);
  assert.equal(calls.length,3,'上次同步後 59 秒回到前景應略過');
  await visibility(page,'hidden');
  await page.clock.setFixedTime(start+180000);
  await visibility(page,'visible');
  await page.waitForFunction(()=>log.locks.length===2);
  assert.equal(calls.length,3,'相機回到前景不能抓稿');
  await page.tap('#to-script');
  await status(/已同步 1 篇/);
  assert.equal(calls.length,4);
  await page.context().close();
  console.log('通過：首頁回到前景同步、60 秒節流與拍攝畫面零請求');
}

async function githubReadme() {
  const mock = await githubPage();
  const {page,calls,status,save} = mock;
  await page.fill('#script','手機草稿');
  mock.listing = [githubFile('README.md','a1'),githubFile('README-1.md','b1')];
  mock.blobs = {a1:'說明',b1:'稿子'};
  await save('octo-demo/scripts');
  await status(/已同步 \d+ 篇/);
  assert.deepEqual(await cardTitles(page),['未命名稿','README-1']);
  assert.match(await page.textContent('#github-status'),/已同步 1 篇.*略過 1 個/);
  mock.listing.push(githubFile('readme.TXT','c1'),githubFile('ReadMe.Markdown','d1'));
  await page.tap('#sync');
  await status(/已同步 1 篇.*略過 3 個/);
  assert.deepEqual(calls.map(c=>c.url),[githubRoot,githubBlob('b1'),githubRoot]);
  await page.context().close();
  console.log('通過：略過三種 README 檔、不分大小寫、保留名稱相近的稿子');
}

async function githubDrafts() {
  const mock = await githubPage();
  const {page,save,status} = mock;
  mock.listing = [githubFile('B.md','b1'),githubFile('A.md','a1')];
  mock.blobs = {a1:'甲',b1:'乙'};
  await save('octo-demo/scripts');
  await status(/已同步 2 篇/);
  assert.deepEqual(await cardTitles(page),['A','B']);
  assert.equal(await page.textContent('#pending'),'待錄 2 篇');
  await editor(page,2,'A','甲');
  const [first] = await libraryData(page);
  assert.equal(await page.evaluate(()=>localStorage.getItem('tp.current')),first.id);
  await page.reload();
  await editor(page,2,'A','甲');

  // A changed file alone must leave even a fresh, empty draft intact.
  await page.tap('#new');
  await page.fill('#title','');
  mock.listing = [githubFile('A.md','a2')];
  mock.blobs.a2 = '甲二';
  await page.tap('#sync');
  await status(/已同步 1 篇/);
  assert.equal((await libraryData(page))[0].text,'甲二');
  await editor(page,3,'','');

  // If a sync removes that draft while its delete dialog is open, confirming
  // the stale dialog must not delete a newly downloaded script instead.
  let release;
  mock.pause = new Promise(resolve=>release=resolve);
  mock.listing.push(githubFile('C.md','c1'));
  mock.blobs.c1 = '丙';
  await page.tap('#sync');
  await page.tap('#library .card:has([aria-current]) .delete');
  release();
  await status(/已同步 2 篇/);
  await page.tap('#confirm-delete');
  assert.deepEqual(await cardTitles(page),['A','B','C']);
  await editor(page,3,'C','丙');
  await page.context().close();

  const another = await githubPage();
  const blank = (await libraryData(another.page))[0];
  const protectedItems = [
    {...blank,text:'手寫內容'},
    {...blank,id:'recorded',recorded:true,recordCount:1,lastRecordedAt:123},
    {...blank,id:'unmarked',recordCount:1,lastRecordedAt:123},
    {...blank,id:'marked',recorded:true},
    {...blank,id:'named',title:'有標題'},
    {...blank,id:'linked',source:'github:octo-demo/scripts/old.md'},
  ];
  await another.page.evaluate(data=>localStorage.setItem('tp.scripts',JSON.stringify(data)),
    [...protectedItems,{...blank,id:'empty'},{...blank,id:'empty-title',title:''}]);
  await another.page.reload();
  another.listing = [githubFile('D.txt','d1')];
  another.blobs.d1 = '丁';
  await another.save('octo-demo/scripts');
  await another.status(/已同步 1 篇/);
  await editor(another.page,protectedItems.length+1,'未命名稿','手寫內容');
  assert.deepEqual((await libraryData(another.page)).slice(0,-1),protectedItems);
  await another.page.context().close();
  console.log('通過：新增時清除未用空白稿、選中首篇新稿、保留有內容、名稱、來源或錄影紀錄的稿子');
}

async function checkTools(page) {
  const buttons = page.locator('.tools button');
  assert.deepEqual(await buttons.allTextContents(),['匯入稿子','貼上','新增']);
  const rows = await buttons.evaluateAll(els=>els.map(el=>{
    const r = el.getBoundingClientRect();
    return [r.top,r.height,r.width,el.scrollWidth<=el.clientWidth];
  }));
  assert.equal(rows.length,3);
  assert.ok(rows.every(([y,h,w,fits])=>y===rows[0][0] && h===48 && Math.abs(w-rows[0][2])<1 && fits));
}

async function githubRow() {
  const mock = await githubPage();
  const {page,calls,save,status} = mock;
  const row = page.locator('#github summary');
  const optional = row.getByText('從 GitHub 自動抓稿（選用）',{exact:true});
  const label = row.getByText('GitHub 抓稿',{exact:true});
  const button = row.getByRole('button',{name:'重新從 GitHub 抓稿',exact:true});
  const open = () => page.locator('#github').evaluate(el=>el.open);
  const message = row.locator('#github-status');
  assert.ok(await optional.isVisible() && await button.isHidden());
  await save('octo-demo/scripts');
  await status(/已同步 0 篇/);
  assert.ok(await label.isVisible() && await optional.isHidden());
  assert.equal(await button.getAttribute('id'),'sync');
  assert.equal(await button.innerText(),'重新抓稿');
  assert.equal(calls.length,1);
  for (const height of [660,874]) {
    await page.setViewportSize({width:402,height});
    await label.tap();
    assert.equal(await open(),false);
    const before = calls.length;
    mock.listing = 404;
    await button.tap();
    await status(/找不到這個 repo/);
    assert.equal(await open(),false);
    assert.deepEqual(calls.slice(before).map(c=>c.url),[githubRoot]);
    await layoutCheck(page,'#github summary > *');
    const box = await button.boundingBox(), line = await row.boundingBox();
    assert.ok(box.height>=36 && box.x+box.width===line.x+line.width);
    assert.ok(line.height<=48);
    assert.ok(await message.evaluate(el=>el.scrollWidth>el.clientWidth &&
      getComputedStyle(el).textOverflow==='ellipsis'));
    await message.tap();
    assert.equal(await open(),true);
    assert.ok(await message.evaluate(el=>el.scrollWidth<=el.clientWidth && el.scrollHeight<=el.clientHeight));
    await layoutCheck(page,'#github summary > *');
    mock.listing = [];
    await button.tap();
    await status(/已同步 0 篇/);
    assert.equal(await open(),true);
    assert.deepEqual(calls.slice(before+1).map(c=>c.url),[githubRoot]);
  }
  await page.tap('#github-disable');
  assert.ok(await optional.isVisible() && await page.isHidden('#sync'));
  await page.context().close();
  console.log('通過：重新抓稿只列檔一次、保留開合、長訊息收合截斷與展開完整顯示');
}

async function libraryHint() {
  const mock = await githubPage();
  const {page,save,status} = mock;
  const hint = page.locator('#library-hint');
  const overflow = () => page.locator('#library').evaluate(el=>el.scrollWidth>el.clientWidth);
  await page.fill('#title','A');
  await page.tap('#new');
  await page.fill('#title','B');
  assert.ok(!await overflow() && await hint.isHidden());
  await page.setViewportSize({width:320,height:660});
  assert.ok(await overflow());
  await page.getByText('共 2 篇，左右滑動 ›',{exact:true}).waitFor({timeout:2000});
  await page.setViewportSize({width:402,height:660});
  await hint.waitFor({state:'hidden'});
  mock.listing = [githubFile('C.md','c1'),githubFile('D.md','d1'),githubFile('E.md','e1')];
  mock.blobs = {c1:'甲',d1:'乙',e1:'丙'};
  await save('octo-demo/scripts');
  await status(/已同步 3 篇/);
  await page.tap('#github-label');
  assert.ok(await overflow() && await hint.isVisible());
  assert.equal(await hint.textContent(),'共 5 篇，左右滑動 ›');
  assert.equal(await hint.evaluate(el=>el.tabIndex),-1);
  await toggle(page,'A').tap();
  assert.equal(await page.textContent('#pending'),'待錄 4 篇');
  assert.equal(await hint.textContent(),'共 5 篇，左右滑動 ›');
  for (const height of [660,874]) {
    await page.setViewportSize({width:402,height});
    await layoutCheck(page,homeLayout);
    const pending = await page.locator('#pending').boundingBox();
    const note = await hint.boundingBox();
    assert.ok(note.x>pending.x+pending.width && Math.abs(note.y+note.height/2-pending.y-pending.height/2)<1);
  }
  await page.tap('#new');
  assert.equal(await hint.textContent(),'共 6 篇，左右滑動 ›');
  for (let count=5;count>=2;count--) {
    await page.locator('#library .delete').last().tap();
    await page.tap('#confirm-delete');
    if (count>2) assert.equal(await hint.textContent(),'共 '+count+' 篇，左右滑動 ›');
  }
  assert.ok(!await overflow() && await hint.isHidden());
  await page.context().close();
  console.log('通過：依卡片實際寬度顯示滑動提示、縮放、同步、增刪和已錄計數');
}

async function githubPublic() {
  const mock = await githubPage();
  const {page,calls,status,save} = mock;
  assert.equal(await page.getByText('從 GitHub 自動抓稿（選用）',{exact:true}).count(),1);
  assert.ok(await page.isHidden('#github-source') && await page.isHidden('#sync'));
  await checkTools(page);
  await page.fill('#title','本機');
  await page.fill('#script','原稿');
  await page.tap('#github summary');
  assert.equal(await page.getAttribute('#github-source','placeholder'),'帳號/repo 或 帳號/repo/資料夾');
  assert.equal(await page.getAttribute('#github-token','type'),'password');
  assert.equal(await page.getAttribute('#github-token','autocomplete'),'off');
  assert.ok(await page.getByText('只需要唯讀 Contents 權限，只會送到 api.github.com').isVisible());
  for (const input of ['octo-demo','https://github.com.invalid/octo-demo/scripts',
    'https://github.com/octo-demo/scripts/tree','octo-demo/scripts/../folder','bad user/scripts']) {
    await save(input);
    await status(/格式/);
    assert.ok(await page.isHidden('#sync'));
  }
  assert.equal(calls.length,0);
  mock.listing = [githubFile('B.md','b1'),githubFile('skip.png','c1'),githubFile('big.txt','big',204801),
    {...githubFile('A.md','abc',204800),download_url:'https://example.invalid/A.md'}];
  mock.blobs = {abc:'# **A**\n【提示】\n- 〇',b1:'---\nkey: B\n---\n> **B**'};
  await save('octo-demo/scripts');
  await status(/已同步 2 篇.*略過 2/);
  assert.deepEqual(calls.map(c=>c.url),[githubRoot,githubBlob('abc'),githubBlob('b1')]);
  assert.deepEqual(calls.map(c=>c.headers.accept),
    ['application/vnd.github+json','application/vnd.github.raw+json','application/vnd.github.raw+json']);
  for (const {headers,method} of calls) {
    assert.equal(method,'GET');
    assert.equal(headers.authorization,undefined);
    assert.equal(headers.referer,undefined);
  }
  await editor(page,3,'本機','原稿');
  assert.deepEqual(await cardTitles(page),['本機','A','B']);
  const [local,a,b] = await libraryData(page);
  assert.equal(a.text,'A\n【提示】\n〇');
  assert.equal(a.source,'github:octo-demo/scripts/A.md');
  assert.equal(a.sha,'abc');
  assert.equal(b.text,'B');
  assert.equal(await page.textContent('#pending'),'待錄 3 篇');
  await page.tap('#github summary');
  for (const height of [660,874]) {
    await page.setViewportSize({width:402,height});
    await page.locator('#home').evaluate(el=>el.scrollTop=0);
    await layoutCheck(page,homeLayout);
    await checkTools(page);
    assert.ok((await page.locator('#github').boundingBox()).height<=48);
    assert.ok(await page.locator('#home').evaluate(el=>el.scrollWidth===el.clientWidth));
  }
  await page.locator(items).nth(1).tap();
  await page.fill('#title','手機標題');
  await page.fill('#script','手機修改');
  const edited = await libraryData(page);
  await page.tap('#sync');
  await status(/已同步 2 篇/);
  assert.equal(calls.length,4);
  assert.deepEqual(await libraryData(page),edited);
  await editor(page,3,'手機標題','手機修改');

  // A changed SHA updates the same source even if its title was edited.
  const recorded = {...edited[1],recorded:true,recordCount:3,lastRecordedAt:123456789};
  await page.evaluate(data=>localStorage.setItem('tp.scripts',JSON.stringify(data)),[local,recorded,b]);
  await page.reload();
  assert.equal(calls.length,4);
  mock.listing = [githubFile('A.md','changed')];
  mock.blobs.changed = '## 第二版';
  await page.tap('#sync');
  await status(/已同步 1 篇/);
  const updated = await libraryData(page);
  assert.deepEqual(updated,[local,{...recorded,title:'A',text:'第二版',updated:updated[1].updated,sha:'changed'},b]);
  assert.ok(updated[1].updated>recorded.updated);
  assert.deepEqual(await cardTitles(page),['本機','B','A']);
  assert.equal(await page.textContent('#pending'),'待錄 2 篇');
  await editor(page,3,'A','第二版');
  await page.context().close();
  console.log('通過：GitHub 公開來源、過濾、清稿、同版本保留手機編輯、更新保留拍攝紀錄和選稿');
}

async function githubPrivate() {
  const mock = await githubPage();
  const {page,calls,status,save} = mock;
  const token = 'FAKE-TEST-ONLY-NOT-A-TOKEN';
  await page.locator('#import-file').setInputFiles(upload('草稿 1.txt','手動匯入'));
  await page.locator('#notice').filter({hasText:'已匯入'}).waitFor();
  await editor(page,2,'草稿 1','手動匯入');
  const [,manual] = await libraryData(page);
  mock.listing = [githubFile('草稿 1.markdown','a1')];
  mock.blobs.a1 = '**更新**';
  const folder = githubRoot + '/drafts/' + encodeURIComponent('資料夾');
  await save('https://github.com/octo-demo/scripts/tree/try-2/drafts/'+encodeURIComponent('資料夾'),token);
  await status(/已同步 1 篇/);
  await editor(page,2,'草稿 1','更新');
  const [,claimed] = await libraryData(page);
  assert.equal(claimed.id,manual.id);
  assert.equal(claimed.source,'github:octo-demo/scripts/drafts/資料夾/草稿 1.markdown');
  assert.deepEqual(calls.map(c=>c.url),[folder+'?ref=try-2',githubBlob('a1')]);
  assert.equal(calls[1].headers.accept,'application/vnd.github.raw+json');
  assert.equal(calls[1].headers.authorization,'Bearer '+token);
  assert.equal(await page.inputValue('#github-token'),'');
  const config = await page.evaluate(()=>JSON.parse(localStorage.getItem('tp.github')));
  assert.equal(config.ref,'try-2');
  assert.ok(config.lastSync>0);
  assert.equal(await page.evaluate(()=>localStorage.getItem('tp.githubToken')),token);
  await page.tap('#copy-log');
  assert.ok((await page.evaluate(()=>log.clipboard)).includes('草稿 1'));
  const noLeaks = async () => {
    const visible = await page.evaluate(()=>[document.body.textContent,log.clipboard,
      ...Object.keys(localStorage).filter(k=>k!=='tp.githubToken').map(k=>localStorage.getItem(k))]);
    assert.ok(![...visible,...mock.messages].join('\n').includes(token));
  };
  await noLeaks();
  await page.reload();
  assert.equal(calls.length,2);
  await page.tap('#github summary');
  assert.equal(await page.inputValue('#github-token'),'');
  assert.equal(await page.getAttribute('#github-token','placeholder'),'已儲存');
  const expire = () => page.evaluate(()=>{
    const config = JSON.parse(localStorage.getItem('tp.github'));
    config.lastSync = Date.now()-61000;
    localStorage.setItem('tp.github',JSON.stringify(config));
  });
  await expire();
  await page.reload();
  await status(/已同步 1 篇/);
  assert.equal(calls.length,3);
  assert.equal(calls[2].url,folder+'?ref=try-2');
  await camera(page);
  await page.tap('#to-script');
  assert.equal(calls.length,3);
  await camera(page);
  await openBeauty(page);
  await setEffect(page,'美膚',30);
  await page.locator('#beauty-view').waitFor({timeout:30000});
  await finishBeauty(page);
  await page.tap('#copy-diagnostics');
  assert.ok((await page.evaluate(()=>log.clipboard)).includes('生效美膚'));
  await noLeaks();
  assert.equal(calls.length,3);
  await page.clock.setFixedTime(new Date(Date.now()+120000));
  await page.tap('#to-script');
  await status(/已同步 1 篇/);
  assert.equal(calls.length,4,'開過美顏後，回首頁仍可同步');
  for (const {headers,url} of calls) {
    assert.equal(headers.authorization,'Bearer '+token);
    assert.equal(headers.referer,undefined);
    assert.ok(!url.includes(token));
  }
  const before = await libraryData(page);
  for (const [code,message] of [
    [404,'找不到這個 repo 或資料夾；私人 repo 需要金鑰'],
    [401,'金鑰無效或過期'],[403,'GitHub 暫時限制連線，稍後再試'],
    [{type:'file'},'這個路徑不是資料夾'],[429,'GitHub 暫時限制連線，稍後再試'],
    ['invalid JSON','這個路徑不是資料夾'],
    ['offline','目前離線，沿用手機裡的稿子'],
  ]) {
    mock.listing = code;
    await page.tap('#sync');
    await status(message);
    assert.deepEqual(await libraryData(page),before);
  }
  mock.listing = [githubFile('草稿 1.markdown','a2'),githubFile('草稿 2.md','b1')];
  mock.blobs = {a2:'不該寫入',b1:404};
  await page.tap('#sync');
  await status('找不到這個 repo 或資料夾；私人 repo 需要金鑰');
  assert.deepEqual(calls.slice(-2).map(c=>c.url),[githubBlob('a2'),githubBlob('b1')]);
  assert.deepEqual(await libraryData(page),before);
  await editor(page,2,'草稿 1','更新');
  await noLeaks();
  await page.tap('#github summary');
  let release;
  mock.pause = new Promise(resolve=>release=resolve);
  const started = page.waitForRequest(folder+'?ref=try-2');
  await page.tap('#sync');
  await started;
  await page.getByRole('button',{name:'停用',exact:true}).tap();
  release();
  assert.deepEqual(await page.evaluate(()=>['tp.github','tp.githubToken'].map(k=>localStorage.getItem(k))),[null,null]);
  const count = calls.length;
  await page.reload();
  assert.ok(await page.isHidden('#sync'));
  assert.equal(calls.length,count);
  assert.deepEqual(await libraryData(page),before);
  await page.context().close();
  console.log('通過：私人來源、分支、同名認領、金鑰保護、回首頁同步與節流、錯誤保留稿子、停用');
}

async function githubLimits() {
  const mock = await githubPage();
  const {page,calls,status,save} = mock;
  mock.listing = [{type:'dir',name:'sub.md'},githubFile('000.txt','000'),
    ...Array.from({length:100},(_,i)=>githubFile(String(100-i).padStart(3,'0')+'.MD',String(100-i)))];
  for (const {name,sha} of mock.listing) if (sha) mock.blobs[sha] = name==='000.txt' ? '---\n***' : '〇';
  await save('octo-demo/scripts/folder');
  await status(/已同步 99 篇.*略過 3/);
  assert.equal(calls[0].url,githubRoot+'/folder');
  assert.equal(calls.length,101);
  assert.equal(calls.at(-1).url,githubBlob('99'));
  const before = await libraryData(page);
  assert.equal(before.length,99);
  assert.equal(before[0].title,'001');
  assert.equal(before.at(-1).title,'099');
  mock.listing = [githubFile('first.md','a1'),githubFile('second.md','b1')];
  mock.blobs = {a1:'甲',b1:'乙'};
  let release;
  mock.pause = new Promise(resolve=>release=resolve);
  const request = page.waitForRequest(githubRoot);
  await save('https://github.com/octo-demo/scripts');
  await request;
  await camera(page);
  release();
  await recording(page,1);
  await page.waitForFunction(() => document.querySelector('#elapsed').textContent === '00:01');
  assert.equal(calls.length,102,'進入相機後不得繼續抓稿');
  assert.deepEqual(await libraryData(page),before);
  await page.tap('#rec');
  await page.locator('#result').waitFor();
  assert.equal(calls.length,102);
  await page.context().close();
  console.log('通過：子資料夾、檔名排序、100 個上限、空稿與拍攝期間取消同步');
}

async function libraryTests() {
  const page = await openPage('library');
  const blank = '未命名稿';
  await editor(page, 1, blank, '');
  await targets(page);
  assert.equal(await page.getAttribute('#notice', 'role'), 'status');
  assert.ok(await page.isHidden('#notice'));
  const legacy = '  **〇**\n〇  ';
  for (const text of [legacy, '']) {
    await page.evaluate(text => {
      localStorage.clear();
      localStorage.setItem('tp.script', text);
    }, text);
    await page.reload();
    await editor(page, 1, blank, text);
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('tp.scripts'))[0].text), text);
    assert.equal(await page.evaluate(() => localStorage.getItem('tp.script')), null);
  }
  const first = '〇'.repeat(96), second = '◇'.repeat(80);
  await page.fill('#title', 'A');
  await page.fill('#script', first);
  await page.tap('#new');
  await editor(page, 2, blank, '');
  await page.fill('#title', 'B');
  await page.fill('#script', second);
  const [scripts, id] = await page.evaluate(() => [
    JSON.parse(localStorage.getItem('tp.scripts')), localStorage.getItem('tp.current'),
  ]);
  assert.equal(new Set(scripts.map(s => s.id)).size, 2);
  assert.ok(scripts.every(s => typeof s.id === 'string' && s.id && Number.isFinite(s.updated)));
  assert.deepEqual(scripts.map(s => [s.title, s.text]), [['A', first], ['B', second]]);
  assert.equal(id, scripts[1].id);
  // An old tab may still write the legacy key after migration.
  await page.evaluate(value => localStorage.setItem('tp.script', value), legacy);
  await page.reload();
  await editor(page, 2, 'B', second);
  assert.equal(await page.evaluate(() => localStorage.getItem('tp.script')), legacy);
  await page.locator(items).first().tap();
  await editor(page, 2, 'A', first);
  await page.reload();
  await editor(page, 2, 'A', first);
  await camera(page);
  assert.equal(await page.textContent('#copy'), first);
  await dragUp(page, 60);
  assert.ok(await offset(page) > 0);
  await page.tap('#to-script');
  await page.locator(items).last().tap();
  await camera(page);
  assert.equal(await page.textContent('#copy'), second);
  assert.equal(await offset(page), 0);
  await page.tap('#to-script');

  const input = page.locator('input#import-file[type=file][multiple]');
  assert.equal(await input.count(), 1);
  assert.ok(await input.isHidden());
  const accept = (await input.getAttribute('accept')).split(',').map(s => s.trim());
  for (const type of ['.txt', '.md', '.markdown', 'text/plain', 'text/markdown']) assert.ok(accept.includes(type));
  const lines = ['---', 'x: 0', '---', '  ', '# A', '## B', '### C', '#### D', '##### E', '###### F',
    '> **G** __H__ *I* [J](#j)', '---', '- K', '* L', '1. M', '***', '', '  ', '', 'N    '];
  const cleaned = 'A\nB\nC\nD\nE\nF\nG H I J\nK\nL\nM\n\nN';
  const [picker] = await Promise.all([page.waitForEvent('filechooser'), page.tap('#import')]);
  assert.equal(await picker.element().getAttribute('id'), 'import-file');
  await input.setInputFiles([upload('C.txt', lines.join('\r\n')), upload('D.1.md', lines.join('\n'))]);
  const notice = page.locator('#notice');
  await notice.filter({ hasText: /已匯入 2 篇/ }).waitFor();
  await editor(page, 4, 'D.1', cleaned);
  await page.locator(items).nth(2).tap();
  await editor(page, 4, 'C', cleaned);
  await input.setInputFiles(upload('D.1.md', '## 〇'));
  await notice.filter({ hasText: /已匯入 1 篇/ }).waitFor();
  await editor(page, 4, 'D.1', '〇');
  const long = 'E'.repeat(50);
  await input.setInputFiles([
    upload('F.txt', 'x'.repeat(200 * 1024 + 1)), upload(long + '.markdown', '*〇*'), upload('G.md', '---\n***\n '),
  ]);
  await notice.filter({ hasText: /G\.md.*空/ }).waitFor();
  assert.match(await notice.textContent(), /F\.txt.*太大/);
  await editor(page, 5, long, '〇');
  assert.ok(await page.locator('#library').evaluate(el => el.scrollWidth > el.clientWidth));
  assert.ok(await page.locator('#home .content').evaluate(el => el.scrollHeight <= el.clientHeight));
  await targets(page);
  await page.reload();
  await editor(page, 5, long, '〇');
  const remove = page.locator('#library button[aria-label^="刪除"]');
  assert.equal(await remove.count(), 5);
  await remove.last().tap();
  await page.locator('dialog[open]').waitFor();
  assert.equal(await page.locator(items).count(), 5);
  await page.tap('#cancel-delete');
  await editor(page, 5, long, '〇');
  for (let n = 5; n > 0; n--) {
    await remove.last().tap();
    await page.tap('#confirm-delete');
    assert.equal(await page.locator(items).count(), Math.max(n - 1, 1));
    assert.equal(await page.locator(current).count(), 1);
    if (n === 5) await editor(page, 4, 'D.1', '〇');
  }
  await editor(page, 1, blank, '');
  await page.reload();
  await editor(page, 1, blank, '');
  await page.evaluate(() => localStorage.setItem('tp.scripts', '['));
  await page.reload();
  await page.fill('#script', '〇');
  assert.match(await notice.textContent(), /無法讀取/);
  assert.equal(await page.evaluate(() => localStorage.getItem('tp.scripts')), '[');
  await page.context().close();
  console.log('通過：舊稿搬移、選稿、編輯、重新載入、提詞起點、批次匯入、清理、同名更新與刪除');

  const paste = await openPage('paste');
  for (const [value, message] of [[undefined, /無法.*剪貼簿/], ['  \n', /剪貼簿.*空/]]) {
    await paste.evaluate(value => { log.clipboard = value; }, value);
    await paste.tap('#paste');
    assert.match(await paste.textContent('#notice'), message);
    await editor(paste, 1, blank, '');
  }
  await paste.evaluate(value => { log.clipboard = value; }, legacy);
  await paste.tap('#paste');
  await editor(paste, 1, blank, legacy);
  const raw = '# **〇**' + '◇'.repeat(10);
  await paste.evaluate(value => { log.clipboard = value; }, raw);
  await paste.tap('#paste');
  await editor(paste, 2, raw.slice(0, 12), raw);
  await paste.evaluate(() => {
    Storage.prototype.setItem = () => { throw new DOMException('Full', 'QuotaExceededError'); };
  });
  await paste.fill('#script', second);
  assert.match(await paste.textContent('#notice'), /無法儲存/);
  await editor(paste, 2, raw.slice(0, 12), second);
  await paste.locator(items).first().tap();
  await editor(paste, 2, blank, legacy);
  await paste.locator(items).last().tap();
  await editor(paste, 2, raw.slice(0, 12), second);
  await paste.context().close();
  console.log('通過：貼上、剪貼簿錯誤與儲存空間不足');
}

try {
  server.listen(0, 'localhost');
  await once(server, 'listening');
  origin = 'http://localhost:' + server.address().port;
  browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--enable-unsafe-swiftshader'] });
  await githubStaleContent();
  await githubPublic();
  await githubRow();
  await githubForeground();
  await githubReadme();
  await githubDrafts();
  await githubPrivate();
  await githubLimits();
  await homeProgress();
  await libraryHint();
  await repairTests();
  await microphoneTests();
  await quickSpeedTests();
  await eyeMatchTapToggle();
  await eyeMatchWhileFilming();
  await eyeMatchVisibility();
  for (const height of [660,874]) {
    await cameraHints(height);
    await rawPathTests('raw', height);
    await beautyRecording(height);
    await rawPathTests('missing', height);
  }
  await beautyRecording(660,'眉毛');
  await beautyMigration();
  await beautySliders();
  await beautySettings();
  await eyeCalibration();
  await beautyInterruptions();
  await queueTests();
  for (const height of [660, 874]) await mobileTests(height);
  await libraryTests();
  const page = await openPage();
  const script = Array.from({ length: 32 }, (_, i) => '〇 '.repeat(6) + '。？！?!'[i % 5]).join('\n');
  await targets(page);
  await page.fill('#title', '測試/A');
  await page.fill('#script', script);
  await page.reload();
  assert.equal(await page.inputValue('#script'), script);
  assert.equal(await page.evaluate(() => log.requests.length), 0);
  await camera(page);
  await targets(page);
  assert.deepEqual(await page.evaluate(() => log.requests), [{
    audio: microphone, video: { facingMode: 'user', width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } },
  }]);
  assert.deepEqual(await page.evaluate(() => log.locks), ['screen']);
  await visibility(page, 'hidden');
  await visibility(page, 'visible');
  await page.waitForFunction(() => log.locks.length === 2);
  const layout = await page.evaluate(() => {
    const v = document.querySelector('#preview'), p = document.querySelector('#prompter');
    const r = v.getBoundingClientRect(), panel = p.getBoundingClientRect(), line = p.querySelector('p');
    for (let el = line; el; el = el.parentElement) {
      if (new DOMMatrix(getComputedStyle(el).transform).a < 0) throw Error('文字被鏡像');
    }
    return {
      full: r.width === innerWidth && r.height === innerHeight && !r.x && !r.y,
      video: v.playsInline && v.muted && getComputedStyle(v).objectFit === 'cover',
      mirror: getComputedStyle(v).transform, top: panel.y, diff: panel.height - innerHeight * 0.4,
      white: getComputedStyle(line).color, lines: p.querySelectorAll('p').length,
      width: line.offsetWidth / panel.width, start: line.getBoundingClientRect().top / panel.height,
      rec: document.querySelector('#rec').offsetWidth,
    };
  });
  assert.ok(layout.full && layout.video && layout.rec >= 72);
  assert.equal(layout.mirror, 'matrix(-1, 0, 0, 1, 0, 0)');
  assert.ok(layout.top === 0 && Math.abs(layout.diff) <= 2);
  assert.ok(Math.abs(layout.width - 0.84) < 0.02 && Math.abs(layout.start - 0.3) < 0.05);
  assert.equal(layout.white, 'rgb(255, 255, 255)');
  assert.equal(layout.lines, 32);
  assert.equal(await font(page), '30px');
  assert.equal(await background(page), 'rgba(0, 0, 0, 0.5)');
  await page.tap('#settings');
  await targets(page);
  assert.equal(await page.innerText('#quick output'), '240 字/分');
  await page.tap('#speed-plus');
  assert.equal(await speed(page), '250');
  await page.tap('#speed-minus');
  assert.equal(await speed(page), '240');
  await page.tap('#font-plus');
  assert.equal(await font(page), '32px');
  for (const [sign, value, size] of [['minus', '120', '20px'], ['plus', '480', '64px']]) {
    await page.evaluate(sign => {
      for (let i = 0; i < 40; i++) {
        document.querySelector('#speed-' + sign).click();
        document.querySelector('#font-' + sign).click();
      }
    }, sign);
    assert.equal(await speed(page), value);
    assert.equal(await font(page), size);
  }
  const dim = page.locator('input#dim[type=range]');
  assert.deepEqual(await dim.evaluate(el => [el.min, el.max, el.value]), ['30', '80', '50']);
  await dim.fill('65');
  assert.equal(await background(page), 'rgba(0, 0, 0, 0.65)');
  await quickSteps(page,-18);
  await checkSpeed(page,300);
  await page.reload();
  await camera(page);
  await page.tap('#settings');
  assert.equal(await speed(page), '300');
  assert.equal(await font(page), '64px');
  assert.equal(await dim.inputValue(), '65');
  assert.equal(await background(page), 'rgba(0, 0, 0, 0.65)');
  await page.evaluate(() => { for (let i = 0; i < 17; i++) document.querySelector('#font-minus').click(); });
  await page.tap('#settings');
  console.log('通過：稿子、預覽、設定、持久化與螢幕喚醒');

  await dragUp(page, 60);
  assert.ok(Math.abs(await offset(page) - 60) < 1);
  await page.tap('#settings');
  await page.tap('#font-plus');
  assert.ok(Math.abs(await offset(page) - 60 * 32 / 30) < 1);
  await page.tap('#font-minus');
  await page.tap('#settings');
  await recording(page, 3);
  await measure(page, 300, 32 * 7);
  await quickSteps(page,-6);
  await checkSpeed(page,240);
  await measure(page, 240, 32 * 7);
  assert.ok(await page.isHidden('#settings'));
  await page.tap('#prompter');
  const paused = await offset(page);
  await dragUp(page, 20);
  await page.waitForTimeout(450);
  assert.equal(await offset(page), paused);
  assert.equal(await page.evaluate(() => log.recorder.state), 'recording');
  assert.match(await page.innerText('#elapsed'), /00:0[4-9]/);
  const line = await page.locator('#copy p').first().evaluate(el => el.getBoundingClientRect().height);
  await page.tap('#back');
  const aligned = Math.floor(paused / line) * line;
  assert.ok(Math.abs(await offset(page) - aligned) < 1);
  await page.tap('#prompter');
  await page.waitForTimeout(400);
  assert.ok(await offset(page) > aligned && await page.isHidden('#countdown'));
  await page.tap('#rec');
  // Computed transforms disappear when the camera screen is hidden.
  const transform = () => page.locator('#copy').evaluate(el => el.style.transform);
  const stopped = await transform();
  await page.locator('#result').waitFor();
  await page.waitForTimeout(150);
  assert.equal(await transform(), stopped);
  await result(page, true);
  console.log('通過：倒數、原始串流、速度、暫停、退句、回放、分享、重拍與釋放資源');

  // At 30 px, the first break falls on line two. The next sentence
  // spans the following lines, so returning just one line is insufficient.
  const wrapped = await openPage('wrapped');
  for (const mark of '。？！?!') {
    await wrapped.fill('#script', '〇'.repeat(15) + mark + '〇'.repeat(60));
    await camera(wrapped);
    const lineHeight = await wrapped.locator('#copy').evaluate(el => parseFloat(getComputedStyle(el).lineHeight));
    await dragUp(wrapped, 155);
    await wrapped.tap('#back');
    assert.ok(Math.abs(await offset(wrapped) - lineHeight) < 1, '沒有回到句首 ' + mark);
    await wrapped.tap('#to-script');
  }
  await wrapped.context().close();

  const short = await openPage('short');
  await short.fill('#script', '〇。〇？〇！〇?〇!\n〇');
  await camera(short);
  await recording(short, 1);
  await short.waitForTimeout(1800);
  const end = await offset(short);
  assert.ok(end > 0);
  assert.ok(await short.evaluate(() => {
    const p = document.querySelector('#copy p:last-child');
    return Math.abs(p.getBoundingClientRect().top - (8 + (document.querySelector('#prompter').clientHeight - 8) * 0.3)) < 2;
  }));
  await short.waitForTimeout(300);
  assert.equal(await offset(short), end);
  assert.equal(await short.evaluate(() => log.recorder.state), 'recording');
  await visibility(short, 'hidden');
  await short.locator('#result').waitFor();
  await visibility(short, 'visible');
  await result(short, false);

  const empty = await openPage('empty');
  // 稿子畫面橫向不遮（Android 鍵盤彈出時視窗會變寬扁），進拍攝畫面後才提示直拿。
  await empty.setViewportSize({ width: 874, height: 402 });
  assert.equal(await empty.getByText('請把手機直拿').isVisible(), false);
  assert.ok(await empty.locator('#script').evaluate(el => {
    const style = getComputedStyle(el);
    return el.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom) >= 5 * parseFloat(style.lineHeight);
  }));
  await empty.setViewportSize({ width: 402, height: 874 });
  await camera(empty);
  await empty.setViewportSize({ width: 874, height: 402 });
  await empty.getByText('請把手機直拿').waitFor();
  await empty.setViewportSize({ width: 402, height: 874 });
  await empty.getByText('還沒貼稿子').waitFor();
  await recording(empty, 1);
  await empty.waitForTimeout(1200);
  assert.equal(await offset(empty), 0);
  await empty.setViewportSize({ width: 874, height: 402 });
  assert.ok(await empty.isHidden('#rotate'));
  await empty.tap('#rec');
  assert.equal(await empty.evaluate(() => log.rotateAtStop), false);
  await empty.locator('#result').waitFor();
  await empty.setViewportSize({ width: 402, height: 874 });
  await result(empty, false);
  console.log('通過：末行停止、切到背景自動保留、未存確認、空稿、橫向與無喚醒 API');

  for (const [mode, message] of [['denied', /允許.*相機/], ['insecure', /HTTPS/], ['unsupported', /不支援.*錄影/]]) {
    const failed = await openPage(mode);
    await failed.tap('#go');
    await failed.getByText(message).waitFor();
    if (mode === 'denied') assert.equal(await failed.evaluate(() => log.requests.length), 1);
    await failed.tap('#to-script');
    await failed.locator('#script').waitFor();
    await failed.context().close();
  }
  assert.deepEqual(external, []);
  assert.deepEqual(errors, []);
  console.log('通過：錯誤提示、零外部請求、零未捕捉例外與 console error');
} finally {
  await browser?.close();
  server.close();
}
