import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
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
  if (req.url.split('?')[0] === '/spike.html') {
    try {
      const html = await readFile(new URL('../spike.html', import.meta.url));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
      return;
    } catch (error) {
      if (error.code !== 'ENOENT') console.error(error);
    }
  }
  res.writeHead(404).end();
});

const errors = [];
const external = [];
let browser, origin;
async function openPage(mode, query = '') {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 2,
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin === origin) return route.continue();
    external.push(url.href);
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(mode => {
    window.calls = [];
    if (mode === 'insecure') {
      Object.defineProperty(navigator, 'mediaDevices', { value: undefined });
      return;
    }
    const get = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async constraints => {
      window.calls.push({ constraints, stopped: window.tracks?.every(t => t.readyState === 'ended') });
      if (mode === 'denied') throw new DOMException('Denied', 'NotAllowedError');
      const stream = await get(constraints);
      window.tracks = stream.getTracks();
      return stream;
    };
    if (mode === 'fallback') {
      MediaRecorder.isTypeSupported = () => false;
      MediaStreamTrack.prototype.getCapabilities = undefined;
    }
    navigator.canShare = data => mode === 'share' && data.files?.[0] instanceof File;
    navigator.share = async data => { window.shared = data.files[0].size; };
    const createURL = URL.createObjectURL.bind(URL);
    URL.createObjectURL = blob => {
      window.recorded = blob;
      return createURL(blob);
    };
    window.MediaRecorder = class extends MediaRecorder {
      constructor(stream, options) {
        super(stream, options);
        window.recorderOptions = options;
      }
      start(...args) {
        const started = performance.now();
        this.addEventListener('stop', () => { window.elapsed = (performance.now() - started) / 1000; });
        return super.start(...args);
      }
    };
  }, mode);
  const response = await page.goto(origin + '/spike.html' + query);
  assert.equal(response.status(), 200, '無法開啟 spike.html');
  assert.equal(await page.evaluate(() => window.calls.length), 0);
  assert.ok(await page.locator('button#start').isVisible());
  return page;
}

async function checkPreview(page, width, height, bps) {
  await page.click('#start');
  await page.waitForFunction(() => {
    const v = document.querySelector('video#preview');
    return v.videoWidth && !v.paused && v.currentTime > 0 && !document.querySelector('#record').disabled;
  });
  const actual = await page.evaluate(types => {
    const v = document.querySelector('#preview');
    const track = v.srcObject.getVideoTracks()[0];
    const { width, height, frameRate } = track.getSettings();
    const caps = track.getCapabilities?.();
    const supported = types.map(t => MediaRecorder.isTypeSupported(t));
    return {
      call: window.calls.at(-1),
      inline: v.hasAttribute('playsinline') && v.hasAttribute('muted') && v.muted,
      transform: getComputedStyle(v).transform,
      report: document.querySelector('#report').innerText,
      lines: [
        'userAgent: ' + navigator.userAgent,
        '螢幕尺寸: ' + screen.width + '×' + screen.height,
        'devicePixelRatio: ' + devicePixelRatio,
        '實際 track 寬度: ' + width, '實際 track 高度: ' + height, '實際 track fps: ' + frameRate,
        '預覽尺寸: ' + v.videoWidth + '×' + v.videoHeight,
        ...['width', 'height', 'frameRate'].map(k => k + ' 上限: ' + (caps?.[k]?.max ?? '不支援')),
        ...types.map((type, i) => type + ': ' + supported[i]),
        '選用 mimeType: ' + (types[supported.indexOf(true)] ?? '瀏覽器預設'),
        'wakeLock: ' + ('wakeLock' in navigator),
      ],
    };
  }, types);
  assert.ok(actual.inline);
  assert.equal(actual.transform, 'matrix(-1, 0, 0, 1, 0, 0)');
  assert.deepEqual(actual.call.constraints, {
    audio: true, video: { facingMode: 'user', width: { ideal: width }, height: { ideal: height }, frameRate: { ideal: 30 } },
  });
  const lines = actual.report.split('\n');
  assert.match(lines[0], /^測試頁版本: spike v\d+/);
  for (const line of [...actual.lines, '要求解析度: ' + width + '×' + height, '要求 videoBitsPerSecond: ' + bps]) {
    assert.ok(lines.includes(line), '缺少 ' + line + '\n' + actual.report);
  }
  return actual.call;
}

async function checkRecording(page, share) {
  assert.equal(await page.isVisible('#save'), false);
  await page.click('#record');
  await page.getByText(/剩下 [1-3] 秒/).waitFor();
  const options = await page.evaluate(() => window.recorderOptions);
  const chosen = await page.evaluate(types => types.find(t => MediaRecorder.isTypeSupported(t)), types);
  assert.deepEqual(options, {
    videoBitsPerSecond: 12000000,
    ...(chosen ? { mimeType: chosen } : {}),
  });
  await page.locator('a#save[download]').waitFor();
  await page.locator('#report').filter({ hasText: '回放尺寸: ' }).waitFor();
  const { type, size, dimensions, elapsed, filename, report } = await page.evaluate(() => {
    const v = document.querySelector('video#playback');
    return {
      type: window.recorded.type, size: window.recorded.size, elapsed: window.elapsed,
      dimensions: v.videoWidth + '×' + v.videoHeight,
      filename: document.querySelector('#save').download,
      report: document.querySelector('#report').innerText,
    };
  });
  assert.ok(elapsed >= 2.8 && elapsed < 5, '錄影秒數 ' + elapsed);
  assert.ok(size > 0);
  assert.match(type, /^video\/(mp4|webm)/);
  assert.ok(filename.endsWith(type.startsWith('video/mp4') ? '.mp4' : '.webm'));
  assert.match(dimensions, /^[1-9]\d*×[1-9]\d*$/);
  const fields = Object.fromEntries(report.split('\n').map(line => {
    assert.match(line, /^[^:]+: .+$/);
    const i = line.indexOf(': ');
    return [line.slice(0, i), line.slice(i + 2)];
  }));
  assert.equal(fields['blob.type'], type);
  assert.equal(Number(fields['檔案大小 (bytes)']), size);
  assert.equal(fields['回放尺寸'], dimensions);
  const seconds = Number(fields['實際秒數']);
  assert.ok(Math.abs(seconds - elapsed) < 0.3);
  assert.ok(Math.abs(Number(fields['平均位元率 (Mbps)']) - size * 8 / seconds / 1e6) < 0.02);
  assert.equal(await page.isVisible('button#share'), share);
  if (share) {
    await page.click('#share');
    assert.equal(await page.evaluate(() => window.shared), size);
  }
  await page.click('#copy');
  await page.waitForFunction(async text => await navigator.clipboard.readText() === text, report);
}

try {
  server.listen(0, 'localhost');
  await once(server, 'listening');
  origin = 'http://localhost:' + server.address().port;
  browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  const page = await openPage('share', '?seconds=3');
  assert.equal(await page.inputValue('#res'), '1920x1080');
  assert.equal(await page.inputValue('#bitrate'), '12');
  await checkPreview(page, 1920, 1080, 12000000);
  await checkRecording(page, true);
  await page.selectOption('#res', '1280x720');
  await page.selectOption('#bitrate', '8');
  assert.ok((await checkPreview(page, 1280, 720, 8000000)).stopped);
  assert.equal(await page.isVisible('#save'), false);
  await page.context().close();
  console.log('通過：前鏡頭預覽、錄影、回放、分享、複製與重測');

  const fallback = await openPage('fallback', '?seconds=3');
  await checkPreview(fallback, 1920, 1080, 12000000);
  await checkRecording(fallback, false);
  await fallback.context().close();
  console.log('通過：瀏覽器預設格式、無能力查詢與無檔案分享');

  for (const mode of ['denied', 'insecure']) {
    const denied = await openPage(mode);
    await denied.click('#start');
    await denied.locator('#report').filter({ hasText: mode === 'denied' ? /允許.*相機/ : /安全.*HTTPS/ }).waitFor();
    assert.ok(await denied.isDisabled('#record'));
    await denied.context().close();
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(external, []);
  console.log('通過：權限拒絕、缺少 mediaDevices、無未捕捉例外、無對外請求');
} finally {
  await browser?.close();
  server.close();
}
