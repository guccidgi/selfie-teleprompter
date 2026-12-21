import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

if (!process.env.PLAYWRIGHT_DIR) {
  console.error('請設定 PLAYWRIGHT_DIR，指向已安裝的 playwright 套件資料夾。');
  process.exit(2);
}
const require = createRequire(resolve(process.env.PLAYWRIGHT_DIR, 'package.json'));
const { chromium } = require('.');
const types = [
  'video/mp4;codecs=avc1,mp4a', 'video/mp4;codecs=hvc1,mp4a', 'video/mp4',
  'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm',
];
const server = createServer(async (req, res) => {
  const path = req.url.split('?')[0];
  const file = path === '/' ? 'index.html' : path.slice(1);
  const mime = { 'index.html': 'text/html; charset=utf-8', 'manifest.webmanifest': 'application/manifest+json',
    'apple-touch-icon.png': 'image/png', 'icon-512.png': 'image/png' }[file];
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
async function openPage(mode = 'share') {
  const context = await browser.newContext({
    viewport: { width: 402, height: 874 }, deviceScaleFactor: 3, hasTouch: true, isMobile: true,
  });
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin === origin) return route.continue();
    external.push(url.href);
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await page.addInitScript(mode => {
    const log = window.log = { requests: [], locks: [], releases: 0, revoked: [] };
    const devices = navigator.mediaDevices;
    const get = devices.getUserMedia.bind(devices);
    devices.getUserMedia = async constraints => {
      log.requests.push(constraints);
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
    navigator.share = async data => { log.shared = data.files[0].size; };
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
    if (mode === 'paste') Object.defineProperty(navigator, 'clipboard', { value: {
      async readText() {
        if (log.clipboard === undefined) throw new DOMException('Denied', 'NotAllowedError');
        return log.clipboard;
      },
    } });
    if (mode === 'insecure') Object.defineProperty(window, 'isSecureContext', { value: false });
    if (mode === 'unsupported') window.MediaRecorder = undefined;
  }, mode);
  const response = await page.goto(origin + (mode === 'share' ? '/' : '/?countdown=1'));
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
async function targets(page) {
  const small = await page.locator('button:visible,a:visible,input:visible,[role=button]:visible').evaluateAll(els =>
    els.filter(el => el.offsetWidth < 48 || el.offsetHeight < 48).map(el => el.id));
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

async function recording(page, seconds) {
  const initial = await offset(page);
  await page.tap('#rec');
  for (let n = seconds; n; n--) {
    await page.locator('#countdown').filter({ hasText: new RegExp('^' + n + '$') }).waitFor();
    assert.equal(await page.evaluate(() => !!log.slice), false);
    assert.equal(await offset(page), initial);
  }
  await page.waitForFunction(() => log.recorder?.state === 'recording');
  assert.ok(await page.isDisabled('#to-script'));
  assert.ok(await page.isHidden('#countdown'));
  assert.deepEqual(await page.evaluate(() => [log.slice, log.raw]), [1000, true]);
  const mimeType = await page.evaluate(types => types.find(t => MediaRecorder.isTypeSupported(t)), types);
  assert.deepEqual(await page.evaluate(() => log.options), {
    ...(mimeType ? { mimeType } : {}), videoBitsPerSecond: 16000000,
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
  assert.match(name, /^selfie-\d{8}-\d{6}\.(mp4|webm)$/);
  assert.ok(name.endsWith(info.type.startsWith('video/mp4') ? '.mp4' : '.webm'));
  assert.equal(await link.getAttribute('href'), await page.locator('#playback').getAttribute('src'));
  assert.equal(await page.isVisible('#save-share'), share);
  if (share) {
    await page.tap('#save-share');
    assert.equal(await page.evaluate(() => log.shared), info.size);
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
  assert.ok(await page.evaluate(() => log.stream.getTracks().every(t => t.readyState === 'ended') && log.releases === log.locks.length));
  await page.context().close();
}

const items = '#library button.script-item';
const current = items + '[aria-current="true"]';
const upload = (name, text) => ({
  name, mimeType: name.endsWith('.txt') ? 'text/plain' : 'text/markdown', buffer: Buffer.from(text),
});
async function editor(page, count, title, text) {
  assert.equal(await page.locator(items).count(), count);
  assert.equal(await page.locator(current).count(), 1);
  const card = await page.textContent(current);
  assert.ok(card.includes(title), card);
  assert.ok(card.includes(Array.from(text.replace(/\s/g, '')).length + ' 字'), card);
  assert.equal(await page.inputValue('#title'), title);
  assert.equal(await page.inputValue('#script'), text);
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
  browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  await libraryTests();
  const page = await openPage();
  const script = Array.from({ length: 32 }, (_, i) => '〇 '.repeat(6) + '。？！?!'[i % 5]).join('\n');
  await targets(page);
  await page.fill('#script', script);
  await page.reload();
  assert.equal(await page.inputValue('#script'), script);
  assert.equal(await page.evaluate(() => log.requests.length), 0);
  await camera(page);
  await targets(page);
  assert.deepEqual(await page.evaluate(() => log.requests), [{
    audio: true, video: { facingMode: 'user', width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } },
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
  await page.tap('#speed-240');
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
  await page.tap('#speed-300');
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
  await recording(page, 3);
  await measure(page, 300, 32 * 7);
  await page.tap('#settings');
  await page.tap('#speed-240');
  await measure(page, 240, 32 * 7);
  await page.tap('#prompter');
  const paused = await offset(page);
  await dragUp(page, 20);
  await page.waitForTimeout(450);
  assert.equal(await offset(page), paused);
  assert.equal(await page.evaluate(() => log.recorder.state), 'recording');
  assert.match(await page.innerText('#elapsed'), /00:0[4-9]/);
  await page.tap('#font-plus');
  assert.ok(Math.abs(await offset(page) - paused * 32 / 30) < 1);
  await page.tap('#font-minus');
  await page.tap('#settings');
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
