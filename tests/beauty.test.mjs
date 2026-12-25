import assert from 'node:assert/strict';
import './mp4stats.test.mjs';
import { recordingBytes, simulateRecording } from './mp4-fixture.mjs';
import { createTracker, EYES, eyeScales } from '../beauty/landmarks.mjs';
import { createDiagnostics } from '../beauty/diagnostics.mjs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { resolve, extname } from 'node:path';

if (!process.env.PLAYWRIGHT_DIR) throw Error('請設定 PLAYWRIGHT_DIR');
const { chromium } = createRequire(resolve(process.env.PLAYWRIGHT_DIR, 'package.json'))('.');
const microphone = { echoCancellation:false, noiseSuppression:false, autoGainControl:false };
const reportedAudio = { echoCancellation:true, noiseSuppression:false, autoGainControl:false, sampleRate:44100, channelCount:2 };
const mime = {
  '.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript', '.js': 'text/javascript',
  '.wasm': 'application/wasm', '.task': 'application/octet-stream', '.png': 'image/png',
};
const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname;
  const type = mime[extname(path)];
  if (type && /^\/(beauty-spike\.html|media\.mjs|mp4repair\.mjs|apple-touch-icon\.png|(?:beauty|vendor\/mediapipe)\/[\w./-]+)$/.test(path)) {
    try {
      const data = await readFile(new URL('..' + path, import.meta.url));
      return res.writeHead(200, { 'Content-Type': type }).end(data);
    } catch {}
  }
  res.writeHead(404).end();
});

let browser, origin;
const errors = [], external = [];
async function open(mode = '') {
  const context = await browser.newContext({
    viewport: { width: 402, height: 874 }, isMobile: true, hasTouch: true,
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) {
      external.push(url.href);
      return route.abort();
    }
    if (mode === 'missing' && url.pathname.endsWith('.task')) return route.fulfill({ status: 404 });
    return route.continue();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(30000);
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => {
    if (m.type() === 'error' && !(mode === 'missing' && m.text().includes('404'))) errors.push(m.text());
  });
  const assets = [];
  context.on('response', r => {
    if (r.url().includes('/vendor/')) assets.push([new URL(r.url()).pathname, r.status()]);
  });
  await page.addInitScript(mode => {
    window.calls = [];
    window.draws = 0;
    if (mode === 'constant' || mode === 'silent') {
      const proto = HTMLVideoElement.prototype;
      const request = proto.requestVideoFrameCallback;
      proto.requestVideoFrameCallback = function(callback) {
        window.firstRequest ??= performance.now();
        if (mode === 'silent' || window.stall) return 0;
        return request.call(this, (now, meta) => callback(now, { ...meta, mediaTime:0 }));
      };
    }
    const get = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async constraints => {
      calls.push(constraints);
      if (mode === 'denied') throw new DOMException('Denied', 'NotAllowedError');
      if (mode === 'OverconstrainedError' && calls.length === 1) throw new DOMException('Audio',mode);
      if (mode === 'TypeError' && calls.length === 1) throw new TypeError('Audio');
      if (['trials','OverconstrainedError','TypeError'].includes(mode)) {
        const stream = await get(constraints);
        // Simulate a browser ignoring a preference and omitting an unsupported field.
        stream.getAudioTracks()[0].getSettings = () => ({
          echoCancellation:true, noiseSuppression:false, autoGainControl:false, sampleRate:44100,
          channelCount:mode === 'TypeError' ? undefined : 2, deviceId:'private-marker',
        });
        return stream;
      }
      if (mode === 'portrait') {
        const c = document.createElement('canvas');
        c.width = 1080;
        c.height = 1920;
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#bf9172';
        setInterval(() => ctx.fillRect(0,0,c.width,c.height), 33);
        return c.captureStream(30);
      }
      if (mode !== 'texture' && mode !== 'grid') return get(constraints);
      const c = document.createElement('canvas');
      c.width = 480;
      c.height = 800;
      const ctx = c.getContext('2d');
      if (mode === 'grid') {
        // Flat patches with independent contrast bars and registration marks.
        ctx.fillStyle = '#cd9c80';
        ctx.fillRect(0,0,480,800);
        ctx.fillStyle = '#a06f53';
        ctx.fillRect(168,154,144,4);
        ctx.fillRect(138,252,204,4);
        ctx.fillRect(210,545,60,4);
        ctx.fillRect(208,442,64,4);
        // Uniform vertical swatches keep the mid-brow profiles independent
        // of the horizontal contrast bar. Leave both outer ends bare.
        ctx.fillStyle = '#73322a';
        ctx.fillRect(155,250,10,6);
        ctx.fillRect(158,230,4,50);
        ctx.fillStyle = '#273456';
        ctx.fillRect(315,250,10,6);
        ctx.fillRect(318,230,4,50);
        ctx.lineWidth = 4;
        ctx.strokeStyle = '#a06f53';
        for (const sign of [-1,1]) {
          ctx.beginPath();
          ctx.moveTo(240+sign*55,462);
          ctx.lineTo(240+sign*84,535);
          ctx.stroke();
        }
        ctx.fillStyle = '#191919';
        ctx.fillRect(238,0,4,110);
        for (const [x,y] of [[135,422],[345,422],[175,681],[305,681],[160,318],[320,318],[240,550],[240,765],[40,430]]) {
          ctx.fillRect(x-6,y-1,12,2);
          ctx.fillRect(x-1,y-6,2,12);
        }
        const grid = ctx.getImageData(0,0,480,800);
        setInterval(() => ctx.putImageData(grid,0,0), 50);
        return c.captureStream(20);
      }
      const data = ctx.createImageData(c.width, c.height);
      let seed = 37;
      for (let i = 0; i < data.data.length; i += 4) {
        seed = seed * 16807 % 2147483647;
        const noise = seed % 56 - 28;
        const x = i/4 % c.width, y = Math.floor(i/4/c.width);
        const hair = x >= 238 && x < 242 && y < 225;
        data.data.set(hair ? [24,20,16,255] : [201 + noise, 151 + noise, 123 + noise, 255], i);
      }
      setInterval(() => ctx.putImageData(data, 0, 0), 60);
      return c.captureStream(20);
    };
    if (mode === 'gl') {
      const getContext = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function(kind, ...args) {
        return kind === 'webgl2' ? null : getContext.call(this, kind, ...args);
      };
    }
    if (mode === 'insecure') Object.defineProperty(navigator, 'mediaDevices', { value: undefined });
    if (mode === 'capture') HTMLCanvasElement.prototype.captureStream = undefined;
    if (mode === 'recorder') window.MediaRecorder = undefined;
    else window.MediaRecorder = class extends MediaRecorder {
      constructor(stream, options) {
        super(stream, options);
        window.options = options;
        window.kinds = stream.getTracks().map(t => t.kind).sort();
      }
      start(...args) { window.timeslice = args[0]; super.start(...args); }
    };
    // Count full-frame passes and local overlays separately. Count each frame once.
    const proto = WebGL2RenderingContext.prototype;
    const {drawArrays,drawArraysInstanced,texImage2D,bindFramebuffer} = proto;
    let offscreen = false, passes = 0, uploads = 0;
    window.renderLog = [];
    proto.bindFramebuffer = function(target, fbo) {
      if (this.canvas.id === 'preview' && target !== this.READ_FRAMEBUFFER) offscreen = !!fbo;
      return bindFramebuffer.call(this,target,fbo);
    };
    proto.texImage2D = function(...args) {
      if (this.canvas.id === 'preview' && args.at(-1) instanceof HTMLCanvasElement) uploads++;
      return texImage2D.apply(this,args);
    };
    proto.drawArraysInstanced = function(mode,first,count,instances) {
      drawArraysInstanced.call(this,mode,first,count,instances);
      if (this.canvas.id === 'preview' && !offscreen && mode === this.TRIANGLE_STRIP)
        renderLog.at(-1).strips += instances;
    };
    proto.drawArrays = function(...args) {
      drawArrays.apply(this, args);
      if (this.canvas.id === 'preview') {
        passes++;
        if (offscreen) return;
        renderLog.push({passes,uploads,strips:0});
        passes = uploads = 0;
        window.firstDraw ??= performance.now();
        draws++;
      }
      if (this.canvas.id === 'preview' && window.sample) {
        const sample = window.sample;
        window.sample = null;
        // Include local overlays drawn after the full-frame pass.
        queueMicrotask(() => sample(this.canvas));
      }
    };
  }, mode);
  const query = mode === 'trials' ? '&trialSeconds=1&longSeconds=2' : '';
  assert.equal((await page.goto(origin + '/beauty-spike.html?seconds=2' + query)).status(), 200);
  assert.equal(await page.evaluate(() => calls.length), 0);
  return { page, assets };
}

function facePoints({ right = 80, left = 100, ratio = .21, other = .30, dx = 0, dy = 0 } = {}) {
  const p = Array.from({length:478}, () => ({ x:.5, y:.5 }));
  function eye(side, x, w, open) {
    const ids = EYES[side].outline;
    const point = (u,v) => ({x:(x+dx+(side==='right'?-1:1)*w*(u-.5))/1000,
      y:(400+dy+v)/800,z:0});
    [0,.08,.2,.35,.5,.65,.8,.92,1].forEach((u,i)=>{
      const h = i===8 ? 0 : w*open/2*Math.sin(Math.PI*u);
      p[ids[(8+i)%16]] = point(u,-h);
      p[ids[8-i]] = point(u,h);
    });
  }
  eye('right',300,right,ratio);
  eye('left',700,left,other);
  p[168] = {x:.5, y:.48};
  p[234] = {x:.1, y:.56};
  p[454] = {x:.9, y:.56};
  return p;
}

const fullUpper = [1.6,1.6,1.58,1.5,1.3], fullLower = Array(5).fill(1.2);
function eyeShapeTests() {
  const near = (a,b) => assert.ok(Math.abs(a-b)<1e-9,`${a} 應接近 ${b}`);
  for (const v of [100,50,0]) {
    const eye = eyeScales({matchStrength:v},'right',{size:1.2});
    near(eye.size,1+.2*v/100);
    near(eye.open,1+.516*v/100);
    assert.equal(eye.tilt,0);
    for (let i=0;i<5;i++) {
      near(eye.upper[i],1+(fullUpper[i]-1)*v/100);
      near(eye.lower[i],1+(fullLower[i]-1)*v/100);
    }
  }
  // Even unusable outer lid points must not prevent width calibration.
  for (const side of ['left','right']) {
    const track = createTracker(), opts = {match:true,side};
    const points = facePoints({right:100,ratio:.3});
    for (const [i,id] of EYES[side].outline.entries()) {
      if (i%4) points[id] = {x:.5,y:.5};
    }
    let eye;
    for (let i=0;i<12;i++) eye = track(points,1000,800,opts,140*i)[side];
    assert.equal(track.calibration.state,'locked');
    near(eye.size,1);
    assert.deepEqual(eye.upper,fullUpper);
    assert.deepEqual(eye.lower,fullLower);
    assert.equal(eye.tilt,0);
  }
  console.log('通過：固定眼瞼曲線、半強度、零強度、等寬與缺少輪廓時仍可套用');
}

function turnedEyeTests() {
  // Start with two eye sockets facing slightly outwards. Rotating flat, coplanar
  // eyes would shorten both by the same factor and let a 2D comparison pass.
  function turn(right, degrees) {
    const p = facePoints({right,ratio:.25,other:.25});
    for (const [side,cx] of [['right',300],['left',700]]) for (const id of EYES[side].outline) {
      const a = Math.sign(cx-500)*Math.PI/9;
      const dx = p[id].x*1000-cx;
      p[id].x = (cx+dx*Math.cos(a))/1000;
      p[id].z = dx*Math.sin(a)/1000;
    }
    p[168].z = -.05;
    p[234].z = p[454].z = .10;
    const a = degrees*Math.PI/180;
    return p.map(({x,y,z=0}) => ({
      x:.5+(x-.5)*Math.cos(a)+z*Math.sin(a),y,z:z*Math.cos(a)-(x-.5)*Math.sin(a),
    }));
  }
  function calibrate(points, side='right', store) {
    const track = createTracker(store);
    for (let i=0;i<12;i++) track(points,1000,800,{match:true,side,eye:0},i*140);
    assert.equal(track.calibration.state,'locked');
    assert.equal(track.calibration.count,12);
    return track.calibration;
  }
  const sizes = [];
  for (const degrees of [-15,0,15]) {
    for (const side of ['left','right']) {
      const {size,baseline} = calibrate(turn(100,degrees),side);
      assert.ok(size>=1 && size<=1.03,`等寬，轉頭 ${degrees}°，${side} 卻量到 ${size}`);
      assert.ok(Math.abs(baseline-.25)<1e-9);
    }
    const smaller = turn(88,degrees);
    const {size} = calibrate(smaller);
    assert.ok(Math.abs(size-1.12)<=.03);
    assert.ok(Math.abs(size-100/88)<1e-9);
    assert.equal(calibrate(smaller,'left').size,1);
    sizes.push(size);
  }
  // Asymmetry of the cheek silhouette alone must not magnify either eye.
  const skewed = turn(100,0);
  skewed[454].x = .78;
  assert.ok(calibrate(skewed).size<=1.03);
  console.log('通過：3D 眼寬，右眼小 12%，轉頭 −15°、正面、15°',sizes);

  const gap = fraction => facePoints({right:100,ratio:.3*fraction});
  for (const fraction of [.6,.8,1.5]) {
    const {size,baseline} = calibrate(gap(fraction));
    assert.ok(size<=1.03 && Math.abs(baseline-.3*fraction)<1e-9);
  }
  // A 14.4 px projected lid gap with 19.2 px of depth is really 24 px.
  const tilted = gap(.48);
  for (const id of EYES.right.outline) tilted[id].z = (tilted[id].y-.5)*800*(4/3)/1000;
  assert.ok(Math.abs(calibrate(tilted).baseline-.24)<1e-9);
  const changing = createTracker();
  const opts = {match:true,side:'right',eye:0,matchStrength:50};
  changing(gap(.48),1000,800,opts,0);
  for (let i=1;i<12;i++) changing(tilted,1000,800,opts,140*i);
  assert.ok(Math.abs(changing.calibration.baseline-.24)<1e-9,'只有 z 變化時仍要採用最新量測');
  for (const width of [55,80,90,100]) for (const height of [12,18,24,29,30,44]) {
    const {size} = calibrate(facePoints({right:width,ratio:height/width}));
    assert.ok(Math.abs(size-Math.min(1.2,100/width))<1e-9);
    assert.ok(width*size<=100*1.03+1e-9);
  }
  assert.equal(calibrate(facePoints({right:120,ratio:24/120})).size,1);
  console.log('通過：3D 睜開基準、眼瞼高度不影響眼寬、放大後寬度不超過基準 103%');

  const d = createDiagnostics({},opts);
  for (const [id,x] of [[454,.776],[234,.224]]) {
    const points = turn(100,0);
    points[id].x = x;
    const track = createTracker();
    track(points,1000,800,opts,0);
    d.calibration = track.calibration;
    assert.equal(track.calibration.count,0);
    assert.equal(d.eyeFields()['被拒原因'],'臉太側');
    assert.equal(d.eyeFields()['半臉寬比（窄側／寬側）'],'0.690');
  }
  const front = turn(88,0), frontRight = calibrate(front);
  d.calibration = calibrate(turn(88,15));
  assert.equal(d.eyeFields()['兩眼寬度比（被補眼／基準眼）'],'0.880');

  for (const version of [undefined,1,2,3,4]) {
    let record = {size:1.15,open:1,baseline:.25,count:17};
    if (version) record.version = version;
    if (version===4) Object.assign(record,{upper:Array(5).fill(1),lower:Array(5).fill(1.6),tilt:1});
    const store = {load:() => record,save:(_,value) => {record=value;}};
    calibrate(front,'right',store);
    assert.equal(record.version,5);
    assert.deepEqual(Object.keys(record).sort(),['baseline','count','size','version']);
    assert.equal(record.size,frontRight.size);
    const next = createTracker(store);
    next(turn(100,0),1000,800,opts,0);
    assert.equal(next.calibration.state,'locked');
    assert.equal(next.calibration.size,frontRight.size);
  }
  d.calibration = {...frontRight,size:1.2};
  assert.equal(d.eyeMatchLabel(),'已校正：放大 10%、上眼皮提高 26%');
  opts.matchStrength = 100;
  assert.equal(d.eyeMatchLabel(),'已校正：放大 20%、上眼皮提高 52%');
  opts.eye = 100;
  assert.equal(d.eyeMatchLabel(),'已校正：放大 12%、上眼皮提高 52%'); // 1.4 / 1.25
  d.calibration = calibrate(turn(100,0));
  assert.equal(d.eyeMatchLabel(),'已校正：放大 0%、上眼皮提高 52%');
  console.log('通過：臉太側拒收、舊版重新校正、按強度與上限顯示補償量');
}

function narrowEyeTests() {
  const opts = { match:true, side:'right', eye:0 };
  const narrow = { right:62, left:100, ratio:.06, other:.28 };
  const track = createTracker();
  const frame = (ms,change={}) => track(facePoints({...narrow,...change}),1000,800,opts,ms).right;
  for (let i=0;i<12;i++) frame(i*140);
  assert.equal(track.calibration.count,12,'被補眼 0.06、基準眼 0.28、寬度比 0.62');
  assert.equal(track.calibration.state,'locked');
  assert.ok(Math.abs(track.calibration.baseline-.06)<1e-9);
  for (let i=0;i<180;i++) {
    const eye = frame(1600+i*33);
    assert.equal(eye.size,1.2);
    assert.equal(eye.open,1.516);
  }
  // 0.06 × 45% = 0.027. Only measurements below that threshold release open.
  assert.equal(frame(7600,{ratio:.027}).open,1.516);
  let previous = 1.516;
  for (const [ratio,goal] of [[.026,1],[.06,1.516]]) {
    for (let i=0;i<6;i++) {
      const eye = frame((goal===1 ? 7700 : 8000)+i*33,{ratio});
      assert.equal(eye.size,1.2);
      assert.ok(Math.abs(eye.open-previous)<=.100001);
      assert.ok(goal===1 ? eye.open<=previous : eye.open>=previous);
      previous = eye.open;
    }
    assert.equal(previous,goal);
    const eye = frame(goal===1 ? 7950 : 8250,{ratio});
    assert.deepEqual(eye.upper,goal===1 ? Array(5).fill(1) : fullUpper);
    assert.deepEqual(eye.lower,goal===1 ? Array(5).fill(1) : fullLower);
    const d = createDiagnostics({},opts);
    d.calibration = track.calibration;
    d.effects = {right:eye};
    assert.equal(d.eyeFields()['上眼瞼倍率'],eye.upper.map(x=>x.toFixed(3)).join(', '));
    assert.equal(d.eyeFields()['下眼瞼倍率'],eye.lower.map(x=>x.toFixed(3)).join(', '));
  }

  const d = createDiagnostics({},opts);
  d.calibration = track.calibration;
  const fields = d.eyeFields();
  assert.equal(fields['基準睜開比'],'0.060');
  assert.equal(fields['兩眼寬度比（被補眼／基準眼）'],'0.620');
  assert.equal(fields['被補眼睜開比'],'0.060');
  assert.equal(fields['另一眼睜開比'],'0.280');
  assert.equal(fields['最近一筆是否接受'],'是');
  assert.equal(fields['被拒原因'],'—');

  const rejected = createTracker();
  for (const [change,reason] of [
    [{other:.04},'基準眼閉合'], [{other:.09},'基準眼閉合'],
    [{right:0},'被補眼量不到'], [{right:100,ratio:.02},'被補眼量不到'],
    [{right:49},'寬度比超出範圍'], [{right:201},'寬度比超出範圍'],
  ]) {
    rejected(facePoints({...narrow,...change}),1000,800,opts,0);
    d.calibration = rejected.calibration;
    assert.equal(d.eyeFields()['最近一筆是否接受'],'否');
    assert.equal(d.eyeFields()['被拒原因'],reason);
    assert.equal(rejected.calibration.count,0);
  }
  rejected(null,1000,800,opts,6000);
  assert.equal(rejected.calibration.state,'empty');
  assert.equal(d.eyeFields()['被拒原因'],'寬度比超出範圍');

  // An old saved scale without an eyelid baseline must be measured again.
  let saved = {version:3,size:1.2,open:1.3,count:25};
  const store = {load:() => saved, save:(_,value) => { saved=value; }};
  const upgrade = createTracker(store);
  for (const [i,change] of [{right:50,ratio:.06},{right:200,ratio:.035},{ratio:.16}].entries()) {
    const eye = upgrade(facePoints({...narrow,...change}),1000,800,opts,i*100).right;
    assert.equal(upgrade.calibration.state,'measuring');
    assert.equal(eye.open,1);
  }
  upgrade(null,1000,800,opts,6000);
  assert.equal(saved.count,3);
  assert.ok(Math.abs(saved.baseline-.06)<1e-9);
  const restored = createTracker(store);
  assert.equal(restored(facePoints(narrow),1000,800,opts,0).right.open,1.516);
  assert.equal(restored.calibration.state,'locked');
  console.log('通過：窄眼校正、45% 閉眼門檻、拒絕原因與舊校正值更新');
}

function eyeTests() {
  const partial = createTracker({load:() => ({version:5,size:1.2,baseline:.21,count:15})});
  const custom = {split:true,left:{size:30,open:0},right:{size:60,open:0},match:true,side:'right'};
  const adjust = matchStrength => partial(facePoints(),1000,800,{...custom,matchStrength});
  assert.equal(adjust(0).right.size,1.15);
  assert.ok(!partial.calibration);
  const half = adjust(50);
  assert.ok(Math.abs(half.right.size-1.15*1.10)<1e-10);
  assert.ok(Math.abs(half.right.open-1.258)<1e-9);
  assert.equal(half.left.size,1.075);
  assert.equal(half.left.open,1);
  assert.ok(Math.abs(adjust(100).right.size-1.38)<1e-10);
  assert.equal(adjust(100).right.open,1.516);
  console.log('通過：補齊按比例套用大小和睜開倍率、保留左右眼調整與倍率上限');

  const options = { match:true, side:'right', eye:0 };
  const track = createTracker();
  const tick = (ms, points, fresh = true) => track(points,1000,800,options,ms,fresh)?.right;
  let seed = 37;
  const noise = () => (seed = seed*16807 % 2147483647)/2147483647*2-1;
  const old = [], sizes = [], opens = [];
  const range = xs => Math.max(...xs)-Math.min(...xs);
  for (let i=0; i<30*58; i++) {
    const p = i<60 ? facePoints() : facePoints({
      right:80+noise()*3, left:100+noise()*4, ratio:.21+noise()*.015,
      other:[.30,.01,.12,.30][Math.floor(i/8)%4]+noise()*.008, dx:noise(), dy:noise(),
    });
    // Original frame-by-frame open ratio and EMA on exactly the same landmarks.
    const ratio = (a,b,u,d) => (p[d].y-p[u].y)/(p[b].x-p[a].x);
    const raw = ratio(362,263,386,374) / ratio(33,133,159,145);
    const value = Math.max(1,Math.min(1.4,raw));
    old.push(i ? .72*old.at(-1)+.28*value : value);
    const eye = tick(i*1000/30,p);
    if (i>=60) {
      sizes.push(eye.size);
      opens.push(eye.open);
      assert.deepEqual(eye.upper,fullUpper);
      assert.deepEqual(eye.lower,fullLower);
      assert.equal(eye.tilt,0);
    }
  }
  console.log('58 秒，舊 open 波動',range(old.slice(60)), '目前 size / open 波動',range(sizes),range(opens));
  assert.ok(range(old.slice(60))>.1);
  assert.equal(range(sizes),0);
  assert.equal(range(opens),0);
  assert.ok(Math.abs(sizes[0]-1.2)<.001);
  assert.ok(Math.abs(opens[0]-1.516)<1e-9);
  const locked = { ...track.calibration };
  tick(59000,null);
  const back = tick(60000,facePoints({ left:45, other:.04 }));
  assert.equal(back.size,sizes[0]);
  assert.equal(back.open,opens[0]);
  assert.deepEqual(track.calibration,locked);
  for (const closing of [true,false]) {
    let last = closing ? opens[0] : 1;
    const goal = closing ? 1 : opens[0];
    for (let i=0; i<10; i++) {
      const eye = tick((closing ? 61000 : 62000)+i*33,facePoints({ ratio:closing ? .01 : .21 }));
      assert.equal(eye.size,sizes[0]);
      assert.ok(Math.abs(eye.open-last)<=.100001);
      assert.ok(closing ? eye.open<=last : eye.open>=last);
      last = eye.open;
    }
    assert.equal(last,goal);
    assert.deepEqual(track.calibration,locked);
  }
  const linked = track(facePoints(),1000,800,{ ...options,eye:100 },63000);
  assert.equal(linked.right.size,1.4);
  assert.equal(linked.left.size,1.25);
  assert.equal(linked.left.open,1);

  const sample = (t,ms,p,fresh=true) => t(p,1000,800,options,ms,fresh)?.right;
  const slow = createTracker();
  for (let i=0;i<11;i++) {
    const v = sample(slow,i*100,facePoints());
    assert.equal(v.size,1);
    assert.equal(v.open,1);
  }
  for (const invalid of [{ ratio:0 },{ other:.03 },{ right:20 },{ left:39 },{ right:0 }])
    sample(slow,1500,facePoints(invalid));
  sample(slow,1800,facePoints(),false);
  assert.equal(slow.calibration.state,'measuring');
  assert.equal(slow.calibration.count,11);
  assert.equal(sample(slow,1900,facePoints({ left:80 })).size,sizes[0]);
  assert.equal(slow.calibration.count,12);
  const early = createTracker();
  for (let i=0;i<20;i++) sample(early,i*50,facePoints());
  assert.equal(early.calibration.state,'measuring');
  sample(early,1500,null);
  assert.equal(early.calibration.state,'locked');

  const few = createTracker();
  for (const [i,p] of [{ left:76,other:.4 },{ left:96,other:.252 },{ left:110,other:.18 }].entries())
    sample(few,i*300,facePoints(p));
  sample(few,5999,null);
  assert.equal(few.calibration.state,'measuring');
  sample(few,6000,null);
  assert.equal(few.calibration.count,3);
  const median = sample(few,6100,facePoints());
  assert.ok(Math.abs(median.size-1.2)<.001 && Math.abs(median.open-1.516)<.001);
  const empty = createTracker();
  sample(empty,0,null);
  sample(empty,6000,null);
  assert.equal(empty.calibration.state,'empty');
  assert.equal(empty.calibration.count,0);
  assert.equal(sample(empty,7000,facePoints()).size,1);
  assert.equal(sample(empty,9000,facePoints()).open,1);
  console.log('通過：固定補償、眨眼步幅、有效樣本、等待、逾時與無樣本');
}

function eyeMotion(amplitude) {
  const track = createTracker(), opts = { eye:40, cheek:50 };
  let seed = 91;
  const jitter = () => ((seed = seed*16807 % 2147483647)/2147483647*2-1)*amplitude;
  const raw = [], result = [], width = [], radius = [];
  for (let i=0;i<500;i++) {
    const dx=jitter(), dy=jitter(), delta=jitter();
    const face = track(facePoints({dx,dy,right:80+delta}),1000,800,opts);
    if (i<30) continue;
    raw.push(dx,dy);
    result.push(face.right.x-300,face.right.y-400);
    width.push(delta);
    radius.push(face.right.radius-80);
  }
  const rms = values => Math.sqrt(values.reduce((s,n) => s+n*n,0)/values.length);
  const centerNoise = rms(result)/rms(raw), radiusNoise = rms(radius)/rms(width);
  console.log('雜訊 ±'+amplitude+'px，中心與半徑剩餘抖動', centerNoise, radiusNoise);
  assert.ok(centerNoise<=.4 && radiusNoise<=.4);
  for (const speed of [.5,2,8]) {
    const moving = createTracker();
    for (let i=0;i<35;i++) {
      const dx=i*speed;
      const {right} = moving(facePoints({dx,dy:dx}),1000,800,opts);
      if (i>=10) assert.ok(Math.max(Math.abs(right.x-300-dx), Math.abs(right.y-400-dx))<=speed+.0001);
    }
  }
}


async function math(page) {
  const r = await page.evaluate(() => {
    const { EYES, inverseEye, ema } = window.__beauty;
    const eye = { x: 50, y: 50, radius: 40 };
    const at = (x, y, size, open = 1) => inverseEye({ x, y }, eye, { size, open });
    const points = Array.from({ length: 478 }, () => ({ x: 0, y: 0 }));
    function set([a,b,u,d], x, w, h) {
      points[a] = { x: x - w/2, y: 50 };
      points[b] = { x: x + w/2, y: 50 };
      points[u] = { x, y: 50 - h/2 };
      points[d] = { x, y: 50 + h/2 };
    }
    const right = [33,133,159,145], left = [362,263,386,374];
    set(right, 30, 16, 3);
    set(left, 70, 20, 6);
    const centers = ['right','left'].map(side => EYES[side].corners.reduce((s,i) => s + points[i].x/2, 0));
    let value = 0;
    return {
      center: at(50,50,1.25), outside: at(92,50,1.25), vertical: at(53,57,1,1.3),
      inside: [1,1.1,1.25].map(s => at(60,50,s)),
      zero: Array.from({length:101}, (_,x) => at(x,47,1)),
      centers,
      step: Array.from({length:20}, () => value = ema(value,1,.35)),
    };
  });
  assert.deepEqual(r.center, { x:50,y:50 });
  assert.deepEqual(r.outside, { x:92,y:50 });
  assert.equal(r.vertical.x, 53);
  assert.ok(Math.abs(r.vertical.y - (50 + 7/1.3)) < .1);
  assert.ok(r.inside[0].x > r.inside[1].x && r.inside[1].x > r.inside[2].x && r.inside[2].x > 50);
  r.zero.forEach((p,x) => assert.deepEqual(p, { x,y:47 }));
  assert.deepEqual(r.centers, [30,70]);
  assert.ok(r.step.every((v,i) => v > (r.step[i-1] ?? 0) && v <= 1) && r.step.at(-1) > .99);
}

async function shot(page, name) {
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  if (process.env.BEAUTY_SHOTS) await page.screenshot({
    path: resolve(process.env.BEAUTY_SHOTS, name + '.png'),
  });
}
async function checkDock(page, state) {
  const panel = await page.locator('#panel').boundingBox();
  const {width,height} = page.viewportSize();
  assert.ok(panel && panel.height >= height*.9 && panel.width >= width*.9,state+' 面板未全螢幕');
  assert.ok(await page.locator('#panel').evaluate(el => el.scrollWidth <= el.clientWidth));
  for (const id of ['fps','diagnostics','toggle','compare']) assert.ok(await page.isVisible('#'+id));
  await shot(page,state);
}

async function checkDrag(page,id,other,release = 'pointerup') {
  const row = page.locator('#'+id).locator('xpath=ancestor::label');
  const before = await row.boundingBox();
  const opacity = await page.evaluateHandle(({id,other}) => () => {
    const read = el => +getComputedStyle(el).opacity;
    return [read(document.querySelector('#panel-bg')),
      read(document.getElementById(other).closest('.slider')),
      read(document.getElementById(id).closest('.slider'))];
  }, {id,other});
  assert.deepEqual(await opacity.evaluate(read => read()),[1,1,1]);
  await page.dispatchEvent('#'+id, release==='touchcancel'?'touchstart':'pointerdown');
  await page.waitForFunction(read => {
    const [bg,sibling,active] = read();
    return bg<=.15 && sibling<=.15 && active===1;
  },opacity,{timeout:500});
  const during = await row.boundingBox();
  for (const prop of ['x','y','width','height']) assert.ok(Math.abs(before[prop]-during[prop])<=1,prop);
  await shot(page,'drag-'+id+'-'+page.viewportSize().height);
  await page.dispatchEvent('#'+id,release);
  await page.waitForFunction(read => read().every(n => n===1),opacity,{timeout:400});
  await opacity.dispose();
}

async function panelLayoutTests() {
  const { page } = await open('texture');
  await start(page,false);
  await syntheticPoints(page);
  await page.evaluate(() => __beauty.setLandmarkOverride(() => points));
  const panel = page.locator('#panel'), hint = page.locator('#scroll-hint');
  for (const height of [874,660]) {
    await page.setViewportSize({width:402,height});
    assert.ok(!await panel.isVisible());
    assert.equal(await page.textContent('#toggle'),'調整');
    assert.deepEqual(await page.locator('#studio :is(input,button,select,summary):visible').evaluateAll(els =>
      els.filter(el => !el.closest('#hud')).map(el => el.id)), ['toggle','compare','record']);
    await shot(page,'closed-'+height);
    await page.click('#toggle');
    await checkDock(page,'basic-'+height);
    assert.equal(await panel.evaluate(el => el.scrollTop),0);
    const inputs = page.locator('#basic input');
    assert.equal(await inputs.count(),7);
    let previous = 0;
    for (const input of await inputs.all()) {
      if (height===660) await input.evaluate(el => el.scrollIntoView({block:'nearest'}));
      const rect = await input.boundingBox();
      assert.ok(rect.width>=300 && rect.height>=44, JSON.stringify(rect));
      assert.ok(rect.y >= (await page.locator('#hud').boundingBox()).height + 8);
      assert.ok(rect.y+rect.height <= (await page.locator('#compare').boundingBox()).y);
      if (height===874) assert.ok(rect.y>=previous);
      previous = rect.y+rect.height;
    }
    if (height===874) assert.equal(await panel.evaluate(el => el.scrollTop),0);
    await panel.evaluate(el => { el.scrollTop = 0; });
    console.log('通過 T25：預設淨空，全螢幕單欄與觸控尺寸',height,await inputs.first().boundingBox());
    await checkDrag(page,'smooth','eye');
    console.log('通過 T26：拖動只留目前一列，位置不變，放手後恢復');
    const mark = await page.locator('.scale small').boundingBox(), smooth = await inputs.first().boundingBox();
    assert.ok(Math.abs(mark.x+mark.width/2 - (smooth.x+smooth.width*.6))<=6);
    await page.fill('#eye','100');
    assert.ok((await pixels(page)).right.changed>500);
    await page.hover('#compare');
    await page.mouse.down();
    await page.waitForFunction(() => +getComputedStyle(document.querySelector('#panel-bg')).opacity<=.15);
    assert.ok((await pixels(page)).all.max<=2);
    await shot(page,'compare-'+height);
    await page.mouse.up();
    assert.ok((await pixels(page)).right.changed>500);
    // A real drag moves focus away from compare after pointerdown.
    const eye = await page.locator('#eye').boundingBox();
    await page.mouse.move(eye.x+eye.width-12,eye.y+eye.height/2);
    await page.mouse.down();
    await page.mouse.move(eye.x+eye.width/2,eye.y+eye.height/2,{steps:5});
    await page.waitForFunction(() => +getComputedStyle(document.querySelector('#panel-bg')).opacity<=.15,
      null,{timeout:500});
    assert.ok(Math.abs(+(await page.inputValue('#eye'))-50)<=1);
    await page.mouse.up();
    await page.fill('#eye','0');
    await page.getByRole('button',{name:'完成',exact:true}).click();
    assert.ok(!await panel.isVisible());
    console.log('通過 T27：自然刻度、按住原圖與完成關閉');
  }
  await page.click('#toggle');
  await page.setViewportSize({width:402,height:660});
  await page.click('#advanced summary');
  await page.check('#eye-split');
  await panel.evaluate(el => { el.scrollTop = 20; });
  assert.ok(await panel.evaluate(el => el.scrollHeight>el.clientHeight));
  await hint.waitFor({state:'visible'});
  await checkDock(page,'scroll-hint');
  await panel.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await hint.waitFor({state:'hidden'});
  await checkEyeColumns(page);
  await shot(page,'scroll-bottom');
  await checkDrag(page,'eye-right','open-left','touchcancel');
  await panel.evaluate(el => { el.scrollTop = 0; });
  await hint.waitFor({state:'visible'});
  await page.setViewportSize({width:402,height:1300});
  await page.waitForFunction(() => {
    const el = document.querySelector('#panel');
    return el.scrollHeight === el.clientHeight;
  });
  await hint.waitFor({state:'hidden'});
  await page.context().close();
  console.log('通過 T28：進階有更多內容才顯示提示，捲到底或面板足夠高時消失');
}

async function checkEyeColumns(page) {
  const box = id => page.locator('#' + id).boundingBox();
  const [left, right, openLeft, openRight] = await Promise.all(
    ['eye-left','eye-right','open-left','open-right'].map(box));
  for (const [a,b] of [[left,right], [openLeft,openRight]]) {
    assert.ok(a.x + a.width <= b.x && a.y === b.y, '左眼滑桿應在同列右眼滑桿的左邊');
    assert.ok([a,b].every(r => r.width >= 44 && r.height >= 44));
  }
  assert.ok(left.x === openLeft.x && right.x === openRight.x && left.y + left.height <= openLeft.y);
}

async function checkPanelScroll(page) {
  const viewport = page.viewportSize();
  await page.setViewportSize({ width:viewport.width, height:650 });
  const panel = page.locator('#panel');
  assert.ok(await panel.evaluate(el => el.scrollHeight > el.clientHeight));
  await panel.hover();
  for (const delta of [400, -400]) {
    await page.mouse.wheel(0, delta);
    await page.waitForFunction(down => {
      const el = document.getElementById('panel');
      return down ? el.scrollTop + el.clientHeight >= el.scrollHeight - 1 : el.scrollTop === 0;
    }, delta > 0);
    assert.equal(await page.evaluate(() => scrollY), 0);
  }
  await page.setViewportSize(viewport);
}
async function start(page, adjust = true) {
  await page.click('#start');
  await page.waitForFunction(() => !document.querySelector('#record').disabled || document.querySelector('#error').textContent);
  assert.equal(await page.textContent('#error'), '');
  if (adjust) await page.click('#toggle');
}

async function diagnostics(page) {
  await page.click('#copy-diagnostics');
  const text = await page.evaluate(() => navigator.clipboard.readText());
  return Object.fromEntries(text.split('\n').map(line => line.split(/: (.*)/s)));
}

async function loopTests() {
  const { page } = await open('constant');
  await start(page);
  const counts = await page.evaluate(async () => {
    const a = draws;
    await new Promise(resolve => setTimeout(resolve, 1000));
    const b = draws;
    await new Promise(resolve => setTimeout(resolve, 950));
    return [b-a, draws-b];
  });
  assert.ok(counts.every(n => n > 0) && counts[0]+counts[1] > 20, '固定 mediaTime 時每段繪製格數 ' + counts);
  await page.click('#toggle');
  assert.ok(await page.isVisible('#diagnostics'));
  assert.ok(await page.isVisible('#copy-diagnostics'));
  let d = await diagnostics(page);
  for (const key of ['測試頁版本','迴圈模式','rVFC 回呼數','繪製格數','推論次數','重複略過數','最後 mediaTime',
    'video.readyState','video.paused','videoWidth×videoHeight','推論 delegate','推論平均 (ms)','繪製平均 (ms)',
    '降頻倍率','fallback','WebGL context 遺失','最後錯誤','userAgent']) assert.ok(d[key], key);
  assert.equal(d['測試頁版本'], 'beauty-spike v11');
  assert.equal(d['迴圈模式'], 'rVFC');
  assert.equal(d['最後 mediaTime'], '0');
  assert.equal(d['推論次數'], '0');
  assert.ok(+d['繪製格數'] > 20 && +d['rVFC 回呼數'] >= +d['繪製格數']);
  console.log('通過 T1、T4：固定 mediaTime 仍繪製、全關零推論、面板收合仍可複製診斷', counts);
  await page.evaluate(() => { window.stall = true; });
  await page.locator('#diagnostics').filter({ hasText:'rAF' }).waitFor({ timeout:2500 });
  assert.match((await diagnostics(page)).fallback, /rAF/);
  const beforeRecovery = await page.evaluate(() => {
    window.stall = false;
    return __beauty.diagnostics()['rVFC 回呼數'];
  });
  await page.waitForFunction(n => {
    const d = __beauty.diagnostics();
    return d['迴圈模式'] === 'rVFC' && d['rVFC 回呼數'] >= n+3;
  }, beforeRecovery, {timeout:2000});
  const recovered = await diagnostics(page);
  assert.equal(recovered['迴圈模式'],'rVFC');
  assert.equal(JSON.parse(recovered['fallback 紀錄']).filter(x => x.includes('rAF → rVFC')).length,1);
  console.log('通過 T16：rAF 期間偵測到回呼恢復，兩秒內切回 rVFC 並留下紀錄');
  const frozen = await page.evaluate(() => {
    document.querySelector('#preview').dispatchEvent(new WebGLContextEvent('webglcontextlost', {
      statusMessage:'模擬預覽中斷',
    }));
    return draws;
  });
  await page.waitForFunction(() => document.querySelector('#fps').textContent === '0.0 fps');
  const line = await page.textContent('#diagnostics');
  await page.waitForFunction(old => document.querySelector('#diagnostics').textContent !== old, line, {timeout:1500});
  assert.equal(await page.evaluate(() => draws), frozen);
  const lost = await diagnostics(page);
  assert.equal(lost['WebGL context 遺失'],'是');
  assert.match(lost['最後錯誤'], /模擬預覽中斷/);
  await shot(page,'stalled');
  await page.context().close();

  const { page:silent } = await open('silent');
  await start(silent);
  const delay = await silent.evaluate(() => firstDraw - firstRequest);
  assert.ok(delay >= 450 && delay < 850, '無回呼切換延遲 ' + delay);
  d = await diagnostics(silent);
  assert.equal(d['迴圈模式'], 'rAF');
  assert.equal(d['rVFC 回呼數'], '0');
  assert.match(d.fallback, /rAF/);
  const before = await silent.evaluate(() => {
    const v = document.querySelector('#source');
    v.getVideoPlaybackQuality = () => ({ totalVideoFrames:1 });
    Object.defineProperty(v,'currentTime',{ get:() => 0 });
    return draws;
  });
  await silent.waitForFunction(n => draws >= n+4, before, { timeout:2000 });
  assert.ok(+(await diagnostics(silent))['重複略過數'] > 0);
  await silent.evaluate(() => {
    navigator.clipboard.writeText = async () => { throw new DOMException('Denied','NotAllowedError'); };
  });
  await silent.click('#copy-diagnostics');
  await silent.locator('#diagnostic-text').filter({hasText:'beauty-spike v11'}).waitFor();
  await shot(silent,'manual-copy');
  await silent.context().close();
  console.log('通過 T2：啟動和途中斷訊皆切到 rAF，時間不動仍更新，剪貼簿失敗可手動複製',delay);
}

// Measure the active loop separately from the first SwiftShader GPU compilation.
// Finish a real detection and turn effects off before starting each timed case.
async function warmDetector(page) {
  await page.fill('#eye','1');
  await page.waitForFunction(() => __beauty.diagnostics()['空結果次數'] > 0);
  await page.fill('#eye','0');
  await page.locator('#status').filter({hasText:'鏡像預覽'}).waitFor();
  return page.evaluate(() => __beauty.diagnostics());
}

async function inferenceTests() {
  const { page } = await open();
  await start(page);
  const strides = await page.evaluate(async () => {
    const { createDiagnostics } = await import('./beauty/diagnostics.mjs');
    const d = createDiagnostics(document.querySelector('#source'));
    return [22,23,45,46,90,91,46,23,10].map(ms => {
      for (let i=0; i<6; i++) d.sample(ms);
      return d.stride;
    });
  });
  assert.deepEqual(strides,[1,2,2,3,3,4,3,2,1]);
  const baseline = await warmDetector(page);
  await page.evaluate(() => __beauty.setDetectDelay(120));
  const before = await page.evaluate(() => draws);
  await page.fill('#smooth','50');
  await page.waitForFunction(n => __beauty.diagnostics()['空結果次數'] >= n+6,
    baseline['空結果次數'], { timeout:6000 });
  const { frames, d } = await page.evaluate(() => ({ frames:draws, d:__beauty.diagnostics() }));
  assert.equal(+d['降頻倍率'],4);
  assert.ok(+d['推論平均 (ms)'] >= 120);
  const detections = d['推論次數'] - baseline['推論次數'];
  assert.ok(detections >= 6 && frames-before > detections*2, JSON.stringify(d));
  assert.equal(d['推論尺寸'], '480×270');
  assert.equal(d['推論執行緒'], 'Worker');
  await shot(page,'slow');
  console.log('通過 T3：慢推論自動降頻', frames-before, '格，推論', detections, '次');
  await page.evaluate(() => {
    __beauty.setDetectDelay(0);
    __beauty.setDetectError('測試推論異常');
  });
  await page.waitForFunction(() => __beauty.diagnostics()['最後錯誤'].includes('測試推論異常'));
  const failure = await diagnostics(page);
  assert.match(failure['最後錯誤'], /Error: 測試推論異常/);
  assert.match(failure.fallback, /GPU.*CPU/);
  await page.waitForFunction(n => draws > n + 3, +failure['繪製格數']);
  await page.context().close();
  console.log('通過 T5：推論錯誤保留原始訊息和 CPU 切換紀錄，預覽繼續');
}
async function pixels(page, grid = false) {
  return page.evaluate(grid => new Promise(resolve => {
    window.sample = canvas => {
      const { width:w, height:h } = canvas;
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const ctx = c.getContext('2d', { willReadFrequently:true });
      function read(source) {
        ctx.drawImage(source,0,0);
        return ctx.getImageData(0,0,w,h).data;
      }
      const a = read(document.querySelector('#source')), b = read(canvas);
      function region(x,y,width,height) {
        let max = 0, before = 0, after = 0, changed = 0, peak = 0;
        for (let j = y; j < y+height; j++) for (let i = x; i < x+width; i++) {
          const n = (j*w+i)*4;
          for (let k=n; k<n+3; k++) {
            const diff = Math.abs(a[k]-b[k]);
            max = Math.max(max, diff);
            peak = Math.max(peak, b[k]);
            if (diff > 2) changed++;
            if (i === w-1) continue;
            before += Math.abs(a[k]-a[k+4]);
            after += Math.abs(b[k]-b[k+4]);
          }
        }
        return { max, before, after, changed, peak };
      }
      function mark(image,x,y) {
        let sx = 0, sy = 0, weight = 0;
        for (let j=y-14;j<y+14;j++) for (let i=x-14;i<x+14;i++) {
          const darkness = Math.max(0,140-image[(j*w+i)*4+1]);
          sx += (i+.5)*darkness;
          sy += (j+.5)*darkness;
          weight += darkness;
        }
        return [sx/weight,sy/weight];
      }
      function contrast(image,line) {
        const luma = (x,y) => {
          const n = (y*w+x)*4;
          return .299*image[n]+.587*image[n+1]+.114*image[n+2];
        };
        let sum = 0;
        for (let i=0;i<48;i++) {
          const [x,y,dx,dy] = line(i);
          sum += .5*(luma(x+dx,y+dy)+luma(x-dx,y-dy))-luma(x,y);
        }
        return sum/48;
      }
      function brightness(x,y,width,height) {
        let sum = 0;
        for (let j=y;j<y+height;j++) for (let i=x;i<x+width;i++) {
          const n = (j*w+i)*4;
          sum += .299*b[n]+.587*b[n+1]+.114*b[n+2];
        }
        return sum/(width*height);
      }
      const fold = sign => i => [Math.floor(240+sign*(55+(12.5+i)*29/73)),474+i,12,0];
      const column = x => Array.from({length:50},(_,i) => brightness(x-1,230+i,2,1));
      resolve({
        ...(grid && {
          cheek: [a,b].map(image => [mark(image,135,422),mark(image,345,422)]),
          jaw: [a,b].map(image => [mark(image,175,681),mark(image,305,681)]),
          background:region(40,758,400,40), sideGrid:region(30,420,20,20), hairline:region(238,20,4,90), nose:region(208,442,64,4),
          folds: [-1,1].map(sign => [a,b].map(image => contrast(image,fold(sign)))),
          lines:[a,b].map(image => contrast(image,i => [190+2*i,155,0,12])),
          temple:region(100,200,280,65), upperLip:region(180,535,120,30),
          render:renderLog.at(-1),
          // Body at x=160/320, halfway along the 14% extensions at x≈103/366.
          profiles:[[column(160),column(103)],[column(320),column(366)]],
          brows:[brightness(156,252,8,3),brightness(316,252,8,3),
            brightness(115,258,6,3),brightness(350,258,6,3),
            brightness(107,260,3,1),brightness(360,260,2,1)],
          tips:[brightness(99,261,3,2),brightness(367,262,2,1)],
          bridge:region(211,226,68,54), beyond:region(70,240,24,40),
          tails:[118,352].map(x => Array.from(b.slice((259*w+x)*4,(259*w+x)*4+3))),
        }),
        center: region((w>>1)-50,(h>>1)-50,100,100),
        ...(w === 480 && {
          right: region(130,300,60,32), left: region(290,300,60,32),
          face: region(150,410,180,70), outside: region(0,0,70,150),
          forehead: region(200,55,26,30), above: region(210,2,60,8),
          lip: region(215,541,50,16), brow: region(138,252,44,6),
          hair: region(238,150,4,60), all: region(0,0,w,h),
        }),
      });
    };
  }), grid);
}
async function syntheticPoints(page) {
  await page.evaluate(() => {
    const p = Array.from({length:478}, () => ({x:.5,y:.5,z:0}));
    function oval(ids,x,y,w,h,angle = 0) {
      ids.forEach((id,i) => {
        const a = angle + 2*Math.PI*i/ids.length;
        p[id] = {x:(x+w*Math.cos(a))/480,y:(y+h*Math.sin(a))/800,z:0};
      });
    }
    oval([10,338,297,332,284,251,389,356,454,323,361,288,397,365,379,378,400,377,152,148,176,149,150,136,172,58,132,93,234,127,162,21,54,103,67,109],240,400,190,300,-Math.PI/2);
    oval([133,155,154,153,145,144,163,7,33,246,161,160,159,158,157,173],160,316,42,24);
    oval([263,249,390,373,374,380,381,382,362,398,384,385,386,387,388,466],320,316,42,24);
    function brow(upper,lower,x,step) {
      [260,255,253,255,257].forEach((y,i) => {
        const half = [5,9,10,9,6][i];
        p[upper[i]] = {x:(x+i*step)/480,y:(y-half)/800};
        p[lower[i]] = {x:(x+i*step)/480,y:(y+half)/800};
      });
    }
    brow([70,63,105,66,107],[46,53,52,65,55],110,25);
    brow([300,293,334,296,336],[276,283,282,295,285],360,-20);
    oval([291,375,321,405,314,17,84,181,91,146,61,185,40,39,37,0,267,269,270,409],240,550,70,32);
    p[98] = {x:200/480,y:445/800};
    p[327] = {x:280/480,y:445/800};
    p[2] = {x:.5,y:460/800};
    window.points = p;
    window.shrinkRight = () => {
      oval([133,155,154,153,145,144,163,7,33,246,161,160,159,158,157,173],160,316,32,12);
      __beauty.setLandmarkOverride(() => p);
    };
  });
}

const additions = { brow:'眉毛', cheek:'蘋果肌', folds:'法令紋', forehead:'抬頭紋', chin:'下巴' };

function checkBrowProfiles(off,strong) {
  const profiles = strong.profiles.map((sections,i) => {
    const [body,tail] = sections.map((s,j) => s.map((v,k) => off.profiles[i][j][k]-v));
    // A visible change must exceed 8 levels of luminance on the 0–255 scale.
    const dark = delta => delta > 8;
    const width = body.filter(dark).length;
    const tailWidth = tail.filter(dark).length;
    // Synthetic middle pair y=243..263. Average the pixels on either side of each sample.
    const at = y => (body[y-231]+body[y-230])/2;
    const center = 230+(body.findIndex(dark)+body.findLastIndex(dark)+1)/2;
    return {width, ratio:width/20, quarters:[at(248)/at(253),at(258)/at(253)],
      tailWidth, tailRatio:tailWidth/width, center};
  });
  console.log('濃眉截面（本人右、左）',profiles);
  for (const p of profiles) {
    assert.ok(p.ratio>=.9,'眉身加深寬度不足');
    assert.ok(p.quarters.every(r => Number.isFinite(r) && r>=.7),'眉身加深過度集中在中心線');
    assert.ok(p.tailRatio>=.35,'延伸段中點太細');
    assert.ok(p.center>=255 && p.center<=257,'加深中心應落在原中線下方 2–4 px');
  }
}

async function eyeSeamTest() {
  const {page} = await open();
  const result = await page.evaluate(async () => {
    const {createRenderer} = await import('./beauty/shaders.mjs');
    const {inverseEye,eyeScales} = await import('./beauty/landmarks.mjs');
    // Exact 8-bit horizontal and vertical ramps. Feed the production WebGL
    // renderer directly to avoid camera encoding and chroma subsampling.
    const source = document.createElement('canvas'), n = 256;
    source.width = source.videoWidth = source.height = source.videoHeight = n;
    const ctx = source.getContext('2d'), ramp = ctx.createImageData(n,n);
    for (let y=0;y<n;y++) for (let x=0;x<n;x++)
      ramp.data.set([x,y,(x+y)>>1,255],4*(y*n+x));
    ctx.putImageData(ramp,0,0);
    const gl = document.createElement('canvas').getContext('webgl2');
    const renderer = createRenderer(gl,{});
    const eye = {x:128,y:128,radius:96};
    function read(scale) {
      renderer.draw(source,scale && {left:{...eye,...scale},right:{...eye,size:1,open:1},cheek:0,chin:0});
      const data = new Uint8Array(n*n*4);
      gl.readPixels(0,0,n,n,gl.RGBA,gl.UNSIGNED_BYTE,data);
      return data;
    }
    const off = read(null);
    const results = [{size:1.2,open:1.5},{size:1.25,open:1},{size:1.4,open:1.5},
      {...eyeScales({matchStrength:100},'left',{size:1.2}),basis:[1,0,0,-1]},
      {...eyeScales({matchStrength:100},'right',{size:1.2}),basis:[-1,0,0,-1]},
      {size:1,open:1,upper:[1,1,1,1.43,1.43],lower:[1,.95,.9,.95,1],tilt:6,basis:[1,0,0,-1]},
      {size:1.2,open:1.3,upper:[1.15,1.2,1.3,1.4,1.45],lower:[1,1,.9,.85,.8],tilt:-5,basis:[-1,0,0,-1]},
    ].map(scale => {
      const on = read(scale);
      let peak = 0, extra = 0, outside = 0, rim = 0, slope = 0, mapping = 0;
      for (let y=1;y<n-1;y++) for (let x=1;x<n-1;x++) {
        const r = Math.hypot(x+.5-eye.x,y+.5-eye.y);
        for (let c=0;c<2;c++) {
          const i = 4*(y*n+x)+c, delta = Math.abs(on[i]-off[i]);
          if (scale.upper && x%5===0 && y%5===0) {
            const at=inverseEye({x:x+.5,y:n-y-.5},eye,scale);
            mapping=Math.max(mapping,Math.abs(on[i]+.5-(c ? at.y : at.x)));
          }
          peak = Math.max(peak,delta);
          if (r>=eye.radius+2) outside = Math.max(outside,delta);
          if (r>=eye.radius-2) rim = Math.max(rim,delta);
          for (const step of [4,4*n]) {
            const change = (on[i+step]-on[i])-(off[i+step]-off[i]);
            extra = Math.max(extra,Math.abs(change));
          }
        }
      }
      for (const epsilon of [.01,.001]) {
        const p = {x:eye.x,y:eye.y+eye.radius-epsilon};
        slope = Math.max(slope,Math.abs(inverseEye(p,eye,scale).y-p.y)/epsilon);
      }
      return {peak,extra,outside,rim,slope,mapping};
    });
    renderer.close();
    return results;
  });
  await page.context().close();
  console.log('眼周漸層：峰值位移、相鄰增量、半徑外、邊緣、邊界斜率',result);
  for (const {peak,extra,outside,rim,slope,mapping} of result) {
    assert.ok(mapping<.55,'WebGL 取樣與 CPU 反向映射一致');
    assert.ok(peak>=5,'確認實際套用形變');
    assert.ok(extra<=1,'相鄰像素差增量最多一階');
    assert.equal(outside,0);
    assert.equal(rim,0);
    assert.ok(slope<.00001);
  }
}

async function newEffectsTest() {
  const { page } = await open('grid');
  await start(page);
  await syntheticPoints(page);
  await page.evaluate(() => __beauty.setLandmarkOverride(() => points));
  assert.deepEqual(await page.locator('#basic input').evaluateAll(els => els.map(el =>
    [el.getAttribute('aria-label'),el.min,el.max,el.value])),
    ['美膚','眼睛大小',...Object.values(additions)].map(name => [name,'0','100','0']));
  assert.ok(await page.getByText('自然',{exact:true}).isVisible());
  await checkDock(page,'seven-controls');
  // Exercise T24 scrolling with advanced open on a short screen.
  await page.setViewportSize({width:402,height:660});
  await page.click('#advanced summary');
  await page.locator('#panel').evaluate(el => { el.scrollTop = el.scrollHeight; });
  await page.locator('#chin').scrollIntoViewIfNeeded();
  assert.ok(await page.evaluate(() => {
    const panel = document.querySelector('#panel');
    const chin = document.querySelector('#chin').getBoundingClientRect();
    return panel.scrollTop > 0 && chin.bottom <= panel.getBoundingClientRect().bottom && !scrollY;
  }));
  await page.click('#advanced summary');
  await page.setViewportSize({width:402,height:874});
  console.log('通過 T24：基本區七條滑桿預設 0，面板內可捲到下巴');
  assert.ok((await pixels(page)).all.max <= 2);
  assert.equal((await diagnostics(page))['推論次數'],'0');
  async function isolate(id,unchanged) {
    await page.fill('#'+id,'100');
    const r = await pixels(page,true);
    for (const k of unchanged) assert.ok(r[k].max <= 2,id+' 改到 '+k+' '+r[k].max);
    await page.fill('#'+id,'0');
    assert.ok((await pixels(page)).all.max <= 2);
    return r;
  }
  const off = await pixels(page,true);
  await page.fill('#brow','50');
  const light = await pixels(page,true);
  await page.fill('#brow','100');
  const strong = await pixels(page,true);
  checkBrowProfiles(off,strong);
  assert.deepEqual(off.render,{passes:1,uploads:0,strips:0});
  for (const r of [light,strong]) assert.deepEqual(r.render,{passes:1,uploads:0,strips:2});
  for (const key of ['forehead','hair','left','right','face','bridge','beyond','outside']) {
    for (const r of [light,strong]) assert.ok(r[key].max<=2,'眉毛改到 '+key);
  }
  off.brows.forEach((v,i) => {
    assert.ok(v > light.brows[i]+2 && light.brows[i] > strong.brows[i]+2,
      JSON.stringify([i,v,light.brows[i],strong.brows[i]]));
  });
  off.tips.forEach((v,i) => {
    assert.ok(Math.abs(v-light.tips[i])<=2 && v-strong.tips[i]>2, '濃的延伸應比淡長');
  });
  // The mid-brow swatches differ, but both bare tails have identical skin.
  // The darker blue swatch should tint both sides, at both strengths.
  assert.ok(off.brows[0]>off.brows[1]+10);
  for (const [result,opacity] of [[light,.18],[strong,.36]]) {
    const [right,left] = result.tails;
    assert.ok(right.every((v,i) => Math.abs(v-left[i])<=2),'兩邊補色不同 '+JSON.stringify(result.tails));
    const expected = [0x27,0x34,0x56].map((v,i) => off.tails[0][i]*(1-opacity+opacity*v/255));
    assert.ok(right.every((v,i) => Math.abs(v-expected[i])<=2),'兩眉應共用最暗的取樣色');
  }
  console.log('通過：兩眉共用最暗的取樣色，淡與濃的眉尾 RGB',light.tails,strong.tails);
  const report = await diagnostics(page);
  assert.equal(report['眉毛'],'100');
  assert.ok(Math.abs(+report['右眉長度 (px)']-101)<1 && Math.abs(+report['左眉長度 (px)']-81)<1);
  await page.fill('#brow','0');
  const restored = await pixels(page,true);
  assert.equal(restored.all.max,0);
  assert.deepEqual(restored.render,off.render);
  console.log('通過：兩眉補色、裸露眉尾、延伸長度、濃淡、眉外與關閉還原');
  const {cheek:[base,lift]} = await isolate('cheek',['outside','sideGrid','left','right','lip','nose']);
  assert.ok(lift[0][0]<base[0][0]-1 && lift[1][0]>base[1][0]+1);
  assert.ok(lift.every((p,i) => p[1]<base[i][1]-1));
  console.log('通過 T18：蘋果肌兩側格點向外、向上，眼唇與臉外不變',lift);
  function checkContrast([before,after]) {
    assert.ok(before>35 && after>0 && after<=before*.5,JSON.stringify({before,after}));
  }
  const {folds} = await isolate('folds',['outside','left','right','upperLip','temple','nose']);
  folds.forEach(checkContrast);
  console.log('通過 T19：兩側暗帶亮度差至少減半，沒有反白',folds);
  const {lines} = await isolate('forehead',['outside','hairline','brow','lip','nose','above']);
  checkContrast(lines);
  console.log('通過 T20：額頭橫紋亮度差至少減半，眉毛不變',lines);
  const {jaw:[original,narrow]} = await isolate('chin',['outside','background','lip','right']);
  const shrink = 1-(narrow[1][0]-narrow[0][0])/(original[1][0]-original[0][0]);
  assert.ok(narrow[0][0]>original[0][0] && narrow[1][0]<original[1][0] && shrink>=.06 && shrink<=.08,JSON.stringify(narrow));
  console.log('通過 T21：下巴兩側向內，背景格點不動，縮幅',shrink);
  for (const id of Object.keys(additions)) await page.fill('#'+id,'100');
  const d = await diagnostics(page);
  for (const name of Object.values(additions)) assert.equal(d[name],'100');
  assert.ok((await pixels(page)).all.changed>100);
  await page.hover('#compare');
  await page.mouse.down();
  assert.ok((await pixels(page)).all.max<=2);
  await page.mouse.up();
  assert.ok((await pixels(page)).all.changed>100);
  await page.context().close();
}

async function renderTests() {
  const { page } = await open('portrait');
  await start(page);
  await syntheticPoints(page);
  const batch = async change => {
    const index = await page.evaluate(change);
    await page.waitForFunction(n => renderLog.length >= n+5, index);
    return page.evaluate(n => renderLog.slice(n,n+5), index);
  };
  const plain = await batch(() => {
    __beauty.setLandmarkOverride(() => points);
    return renderLog.length;
  });
  assert.ok(plain.every(f => f.passes === 1 && f.uploads === 0), JSON.stringify(plain));
  const active = await batch(() => {
    for (const id of ['eye','smooth']) {
      const slider = document.getElementById(id);
      slider.value = '100';
      slider.dispatchEvent(new Event('input'));
    }
    return renderLog.length;
  });
  assert.deepEqual(active.map(f => f.uploads), [1,0,0,0,0]);
  assert.ok(active.every(f => f.passes === 3), JSON.stringify(active));
  const updated = await batch(() => {
    points[10].y += .02;
    __beauty.setLandmarkOverride(() => points.map(p => ({...p})));
    return renderLog.length;
  });
  assert.deepEqual(updated, active);
  await page.click('#advanced summary');
  await page.check('#eye-split');
  for (const id of ['eye-left','eye-right','open-left','open-right']) await page.fill('#'+id,'100');
  await page.waitForFunction(() => __beauty.diagnostics()['找到臉次數'] >= 4);
  const split = await diagnostics(page);
  assert.equal(split['生效美膚'],'100');
  assert.equal(split['左眼倍率'],'1.250');
  assert.equal(split['右眼睜開倍率'],'1.300');
  // Compare the number of rendered frames over the same 30 camera frames.
  const measure = () => page.evaluate(async () => {
    const video = document.querySelector('#source');
    const next = () => new Promise(resolve => video.requestVideoFrameCallback((_,m) => resolve(m.presentedFrames)));
    const start = await next(), first = draws, attempts = __beauty.diagnostics()['推論次數'];
    let n;
    do { n = await next()-start; } while (n < 30);
    return {frames:30*(draws-first)/n, attempts:__beauty.diagnostics()['推論次數']-attempts};
  });
  const baseline = await measure();
  // Keep the baseline unchanged. Use the old production strong levels for all effects.
  await page.uncheck('#eye-split');
  await page.fill('#smooth','70');
  await page.fill('#eye','40');
  for (const id of Object.keys(additions)) await page.fill('#'+id,id==='chin'?'60':'100');
  await page.evaluate(() => localStorage.setItem('tp.eyeMatch',JSON.stringify({
    right:{version:5,size:1.2,count:15,baseline:.2}
  })));
  await page.check('#eye-match');
  await page.selectOption('#eye-match-side','right');
  const full = await measure();
  assert.equal((await diagnostics(page))['眉毛'],'100');
  assert.deepEqual(await page.evaluate(() => renderLog.at(-1)),{passes:3,uploads:0,strips:2});
  assert.ok(baseline.attempts && full.attempts && full.frames>=baseline.frames, JSON.stringify({baseline,full}));
  console.log('通過 T23：每 30 個相機影格的繪製格數',baseline,full);
  const fps = await page.evaluate(async () => {
    const start = performance.now(), first = draws;
    await new Promise(resolve => setTimeout(resolve,2000));
    return (draws-first)*1000/(performance.now()-start);
  });
  assert.ok(fps > 0);
  const d = await diagnostics(page);
  assert.equal(d['生效美膚'],'70');
  assert.equal(d['左眼倍率'],'1.100');
  assert.equal(d['右眼倍率'],'1.320');
  assert.equal(d['下巴'],'60');
  assert.equal(d['右眼睜開倍率'],'1.516');
  assert.equal(d['繪製路徑'], '多段 270×480');
  assert.equal(d['遮罩尺寸'], '135×240');
  assert.equal(+d['遮罩上傳次數'], 2);
  assert.match(d['GPU 繪製時間 (ms)'], /^(未提供|\d+\.\d+)$/);
  await page.locator('#diagnostics').filter({hasText:/繪 \d+\.\d ms/}).waitFor();
  await shot(page,'portrait');
  console.log('通過 T11：1080×1920 原圖單次繪製，美膚多段繪製，遮罩只上傳兩次，全開繪製 fps',fps.toFixed(1),'GPU ms',d['GPU 繪製時間 (ms)']);
  await page.context().close();
}

async function shaderTest() {
  const {finalFragment} = await import('../beauty/shaders.mjs');
  assert.ok(finalFragment?.includes('void main()'));
  const samples = finalFragment.match(/\b(?:texture\w*|texelFetch)\s*\(/g) || [];
  assert.ok(samples.length > 0 && samples.length <= 6, '最終 pass 取樣數 '+samples.length);
  assert.doesNotMatch(finalFragment, /\b(for|while|do)\b/);
  console.log('通過 T12：最終 pass 無迴圈，靜態取樣數',samples.length);
}

async function faceReturnTest() {
  const { page } = await open('texture');
  await syntheticPoints(page);
  await page.evaluate(() => {
    window.inView = true;
    __beauty.setDetectOverride(() => inView ? points : null);
  });
  await start(page);
  await page.fill('#eye','100');
  await page.waitForFunction(() => __beauty.diagnostics().activeEffects);
  const initial = await page.evaluate(() => __beauty.diagnostics()['推論組合']);
  assert.equal(initial,'Worker+GPU');
  const startTime = await page.evaluate(() => {
    window.inView = false;
    return performance.now();
  });
  const warning = '美顏沒有啟動：找不到臉';
  await page.locator('#status').filter({hasText:warning}).waitFor({timeout:4000});
  assert.ok(await page.evaluate(t => performance.now()-t >= 2000, startTime));
  await page.waitForFunction(() => __beauty.diagnostics()['空結果次數'] >= 100);
  const away = await diagnostics(page);
  assert.equal(away['推論組合'],initial);
  assert.equal(away['此組合曾找到臉'],'是');
  assert.equal(away.activeEffects,'false');
  assert.equal(await page.textContent('#status'),warning);
  await page.evaluate(() => { window.inView = true; });
  await page.waitForFunction(() => __beauty.diagnostics().activeEffects);
  assert.equal(await page.textContent('#status'),'鏡像預覽');
  const back = await diagnostics(page);
  assert.equal(back['推論組合'],initial);
  assert.doesNotMatch(back.fallback,/Worker\+/);
  await page.context().close();
  console.log('通過 T10、T14：找到臉後連續 100 次空結果只提示，回到鏡頭前仍用原組合');
}

async function visibilityTest() {
  const { page } = await open('constant');
  await start(page);
  await warmDetector(page);
  await page.evaluate(() => {
    window.setHidden = hidden => {
      Object.defineProperty(document,'hidden',{configurable:true,value:hidden});
      Object.defineProperty(document,'visibilityState',{configurable:true,value:hidden?'hidden':'visible'});
      document.dispatchEvent(new Event('visibilitychange'));
    };
    __beauty.setDetectOverride(() => []);
  });
  await page.fill('#eye','100');
  await page.waitForFunction(() => {
    const d = __beauty.diagnostics();
    return d['迴圈模式'] === 'rVFC' && d['連續空結果次數'] >= 3;
  });
  const [before, hidden, grace, stalled] = await page.evaluate(async () => {
    const read = () => __beauty.diagnostics();
    const wait = ms => new Promise(resolve => setTimeout(resolve,ms));
    const before = read();
    setHidden(true);
    await wait(700);
    const hidden = read();
    setHidden(false);
    await wait(800);
    const grace = read();
    window.stall = true;
    setHidden(true);
    await wait(700);
    setHidden(false);
    await wait(800);
    window.stall = false;
    return [before,hidden,grace,read()];
  });
  assert.equal(hidden['推論次數'],before['推論次數']);
  assert.ok(grace['空結果次數'] > hidden['空結果次數']);
  for (const phase of [hidden,grace,stalled]) {
    assert.equal(phase['連續空結果次數'],before['連續空結果次數']);
    assert.equal(phase['迴圈模式'],'rVFC');
    assert.deepEqual(phase['fallback 紀錄'],before['fallback 紀錄']);
  }
  await page.waitForFunction(n => __beauty.diagnostics()['連續空結果次數'] > n,
    before['連續空結果次數'], {timeout:2500});
  await page.context().close();
  console.log('通過 T17：背景與回到前景第一秒不累計連續空結果，也不觸發 watchdog');
}

async function emptyResultTests() {
  const { page } = await open('texture');
  await syntheticPoints(page);
  await page.evaluate(() => {
    window.attempts = {};
    __beauty.setDetectOverride(combo => {
      attempts[combo] = (attempts[combo] || 0) + 1;
      return combo === 'Worker+CPU' ? [] : null;
    });
  });
  await start(page);
  await page.fill('#eye','100');
  const warning = '美顏沒有啟動：找不到臉';
  await page.waitForFunction(() => attempts['主執行緒+CPU'] >= 34);
  const tries = await page.evaluate(() => attempts);
  assert.deepEqual(Object.keys(tries),['Worker+GPU','Worker+CPU','主執行緒+CPU']);
  assert.equal(tries['Worker+GPU'],30);
  assert.equal(tries['Worker+CPU'],30);
  const d = await diagnostics(page);
  assert.equal(d['推論組合'],'主執行緒+CPU');
  assert.equal(d['找到臉次數'],'0');
  assert.equal(d['此組合曾找到臉'],'否');
  assert.ok(+d['空結果次數'] >= 94);
  assert.equal(d.activeEffects,'false');
  // The rVFC watchdog may also fire during a slow CPU initialization.
  const history = JSON.parse(d['fallback 紀錄']).filter(entry => entry.includes('Worker+'));
  assert.equal(history.length,2,d['fallback 紀錄']);
  assert.match(history[0],/Worker\+GPU → Worker\+CPU/);
  assert.match(history[1],/Worker\+CPU → 主執行緒\+CPU/);
  assert.equal(await page.textContent('#status'),warning);
  await shot(page,'no-face');
  await page.evaluate(() => __beauty.setDetectOverride(() => points));
  await page.waitForFunction(() => __beauty.diagnostics().activeEffects);
  assert.equal(await page.textContent('#status'),'鏡像預覽');
  assert.ok((await pixels(page)).right.changed > 500);
  await page.context().close();
  console.log('通過 T6、T15：從啟動就回空，連續 30 次才依序切換、停在主執行緒 CPU、無臉提示與恢復',tries,d['fallback 紀錄']);

  const {page:recovered} = await open('texture');
  await syntheticPoints(recovered);
  await recovered.evaluate(() => __beauty.setDetectOverride(combo => combo === 'Worker+GPU' ? [] : points));
  await start(recovered);
  await recovered.fill('#eye','100');
  await recovered.fill('#smooth','80');
  await recovered.waitForFunction(() => __beauty.diagnostics()['找到臉次數'] >= 31);
  const info = await diagnostics(recovered);
  assert.equal(info['推論組合'],'Worker+CPU');
  assert.equal(info['空結果次數'],'30');
  assert.equal(info['此組合曾找到臉'],'是');
  assert.equal(JSON.parse(info['fallback 紀錄']).filter(entry => entry.includes('Worker+')).length,1);
  assert.equal(info['最近一次特徵點數'],'478');
  assert.equal(info['右眼中心 (px)'],'160.0, 316.0');
  assert.equal(info['右眼寬度 (px)'],'84.0');
  assert.equal(info['生效美膚'],'80');
  assert.equal(info['左眼倍率'],'1.250');
  assert.equal(info['右眼倍率'],'1.250');
  assert.equal(info.activeEffects,'true');
  assert.ok(+info['fragment highp 精度'] > 0);
  assert.match(await recovered.textContent('#diagnostics'), /臉 有/);
  assert.ok((await pixels(recovered)).right.changed > 500);
  console.log('通過 T6、T7：Worker+CPU 恢復 478 點，效果生效並留在該組合，平均繪製 ms',info['繪製平均 (ms)']);

  await recovered.fill('#eye','0');
  await recovered.fill('#smooth','0');
  await recovered.click('#advanced summary');
  assert.ok(!await recovered.isChecked('#show-landmarks'));
  await recovered.check('#show-landmarks');
  await recovered.waitForFunction(() => {
    const c = document.querySelector('#landmarks');
    const pixel = (x,y) => c.getContext('2d').getImageData(x,y,1,1).data[3];
    return pixel(118,316) && pixel(362,316) && pixel(240,22) && !pixel(240,100);
  });
  assert.ok(await recovered.isVisible('#landmarks'));
  assert.ok(await recovered.evaluate(() => {
    const layer = document.querySelector('#landmarks'), preview = document.querySelector('#preview');
    return layer.width === preview.width && layer.height === preview.height &&
      getComputedStyle(layer).transform === getComputedStyle(preview).transform;
  }));
  assert.ok((await pixels(recovered)).all.max <= 2, '特徵點不可畫入錄影畫布');
  await shot(recovered,'points');
  await recovered.uncheck('#show-landmarks');
  await recovered.locator('#landmarks').waitFor({state:'hidden'});
  await recovered.context().close();
  console.log('通過 T9：預覽有眼睛與輪廓點，錄影畫布維持原圖');
}

async function textureTest() {
  const { page } = await open('texture');
  await page.evaluate(async () => {
    // Exercise the no-worker path and its GPU -> CPU recovery.
    window.Worker = undefined;
    const { FaceLandmarker } = await import('./vendor/mediapipe/vision_bundle.mjs');
    const create = FaceLandmarker.createFromOptions.bind(FaceLandmarker);
    window.delegates = [];
    FaceLandmarker.createFromOptions = (files, options) => {
      delegates.push(options.baseOptions.delegate);
      if (options.baseOptions.delegate === 'GPU') throw Error('模擬 GPU 初始化失敗');
      return create(files, options);
    };
    HTMLVideoElement.prototype.requestVideoFrameCallback = undefined;
    navigator.canShare = data => data.files?.[0] instanceof File;
    navigator.share = async data => { window.shared = data.files[0].size; };
  });
  await start(page);
  assert.deepEqual(await page.evaluate(() => delegates), ['GPU','CPU']);
  await syntheticPoints(page);
  await page.evaluate(() => __beauty.setLandmarkOverride(() => points));
  const slider = (id, value) => page.locator('#'+id).fill(String(value));
  assert.ok((await pixels(page)).all.max <= 2);
  await slider('eye',100);
  let r = await pixels(page);
  assert.ok(r.right.changed > 500 && r.left.changed > 500 && r.outside.max <= 2);
  await checkDock(page,'basic');
  await page.click('#advanced summary');
  await checkDock(page,'advanced');
  await page.check('#eye-split');
  await slider('eye-left',0);
  await slider('eye-right',100);
  await slider('open-right',60);
  await checkDock(page,'split');
  await checkEyeColumns(page);
  r = await pixels(page);
  assert.ok(r.right.changed > 500 && r.left.max <= 2);
  await page.hover('#compare');
  await page.mouse.down();
  assert.ok((await pixels(page)).all.max <= 2);
  await page.mouse.up();
  assert.ok((await pixels(page)).right.changed > 500);
  await checkPanelScroll(page);
  await page.uncheck('#eye-split');
  await slider('eye',0);
  await slider('smooth',100);
  r = await pixels(page);
  assert.ok(r.face.before > 0 && r.face.after <= .5*r.face.before, JSON.stringify(r));
  console.log('通過 T8：膚色雜訊區域相鄰像素差下降', (100*(1-r.face.after/r.face.before)).toFixed(1)+'%');
  for (const k of ['outside','lip','brow','left','right','hair']) assert.ok(r[k].max <= 2, k+' '+r[k].max);
  assert.ok(r.forehead.before > 0 && r.forehead.after <= .5*r.forehead.before, JSON.stringify(r.forehead));
  assert.ok(r.above.max <= 2, JSON.stringify(r.above));
  console.log('通過 T13：延伸額頭局部對比下降', (100*(1-r.forehead.after/r.forehead.before)).toFixed(1)+'%，上方不變');
  await slider('smooth',0);
  assert.ok((await pixels(page)).all.max <= 2);
  // The selected eyelids still move when the calibrated widths match.
  await page.evaluate(() => {
    const base = {version:5,size:1,baseline:.5,count:20};
    localStorage.setItem('tp.eyeMatch',JSON.stringify({left:base,right:base}));
  });
  await page.check('#eye-match');
  for (const side of ['right','left']) {
    await page.selectOption('#eye-match-side',side);
    const warped = await pixels(page);
    assert.ok(warped[side].changed>100 && warped[side==='left'?'right':'left'].max<=2);
  }
  await page.uncheck('#eye-match');
  assert.ok((await pixels(page)).all.max <= 2);
  await page.evaluate(() => localStorage.removeItem('tp.eyeMatch'));
  console.log('通過：等寬時只對指定側套用眼瞼曲線，關閉還原');
  await page.evaluate(() => shrinkRight());
  await page.check('#eye-match');
  await page.selectOption('#eye-match-side','right');
  await page.getByText('請正對鏡頭 2 秒，正在量兩眼大小',{exact:true}).waitFor({timeout:4000});
  assert.ok((await pixels(page)).all.max <= 2);
  await page.getByText('已校正',{exact:true}).waitFor({timeout:7500});
  const locked = await diagnostics(page);
  assert.equal(locked['校正狀態'],'已校正');
  assert.equal(locked['套用 size'],'1.200');
  assert.equal(locked['上眼瞼倍率'],'1.600, 1.600, 1.580, 1.500, 1.300');
  assert.equal(locked['下眼瞼倍率'],'1.200, 1.200, 1.200, 1.200, 1.200');
  assert.equal(locked['基準睜開比'],'0.375');
  assert.equal(locked['兩眼寬度比（被補眼／基準眼）'],'0.762');
  assert.equal(locked['最近一筆是否接受'],'是');
  assert.ok(locked['校正樣本數'] > 0);
  assert.ok(await page.getByRole('button',{name:'重新校正'}).isVisible());
  r = await pixels(page);
  assert.ok(r.right.changed > 500 && r.left.max <= 2);
  await checkDock(page,'match');
  assert.ok(await page.isVisible('#eye') && !await page.isVisible('#eye-split'));
  await page.locator('#eye').scrollIntoViewIfNeeded();
  assert.ok(await page.locator('#eye').isEnabled());
  const aligned = +(await diagnostics(page))['右眼倍率'];
  assert.equal(aligned,1.200);
  for (const value of [20,100]) {
    await slider('eye',value);
    await pixels(page);
    const d = await diagnostics(page);
    const linked = 1+.25*value/100;
    assert.equal(+d['左眼倍率'],linked);
    assert.ok(Math.abs(+d['右眼倍率']-Math.min(1.4,1.2*linked)) < .001);
  }
  await slider('eye',0);
  console.log('通過 T22：單眼補償後兩眼一起放大，總倍率上限 1.4');
  await page.selectOption('#eye-match-side','left');
  assert.ok((await pixels(page)).all.max <= 2);
  await slider('smooth',100);
  await page.evaluate(() => __beauty.setLandmarkOverride(() => null));
  assert.ok((await pixels(page)).all.max <= 2);
  await page.evaluate(() => shrinkRight());
  await page.selectOption('#eye-match-side','right');
  await page.waitForFunction(() => __beauty.diagnostics()['右眼倍率']==='1.200');
  assert.equal((await diagnostics(page))['校正樣本數'],locked['校正樣本數']);
  for (const id of Object.keys(additions)) await slider(id,100);
  await page.click('#record');
  await page.click('#toggle');
  assert.ok(!await page.isVisible('#panel'));
  await page.click('#toggle');
  await slider('cheek',80);
  await slider('cheek',100);
  await page.hover('#compare');
  await page.mouse.down();
  assert.ok((await pixels(page)).all.max <= 2);
  await page.mouse.up();
  assert.ok((await pixels(page)).right.changed > 500);
  await page.locator('#report').filter({ hasText:'回放尺寸: 480×800' }).waitFor();
  const report = await page.innerText('#report');
  for (const line of ['推論 delegate: CPU','美膚: 100','自動對齊: 開','要補的那隻眼: 右眼',...Object.values(additions).map(name => name+': 100')]) {
    assert.ok(report.split('\n').includes(line), report);
  }
  await page.click('#share');
  assert.ok(await page.evaluate(() => shared > 0));
  await page.context().close();
}

async function repairTests() {
  const {page} = await open('trials');
  await simulateRecording(page);
  await start(page,false);
  await page.tap('#long-trial');
  const report = page.locator('#trial-report');
  await report.filter({hasText:'L2. '}).waitFor();
  const sections = (await report.innerText()).split(/\n\nL[12]\. /).slice(1);
  assert.equal(sections.length,2);
  for (const section of sections) {
    assert.match(section,/影像 sample 數: 4/);
    assert.match(section,/\n異常 duration 數: 1\n#2 @ 0\.033s/);
    assert.match(section,/\n修補後異常 duration 數: 0（修補 1 筆）/);
  }
  await page.tap('#record');
  await page.locator('#result').waitFor();
  assert.equal(await page.getAttribute('#save','href'),await page.getAttribute('#playback','src'));
  const bytes = await page.locator('#save').evaluate(async a => Array.from(new Uint8Array(await (await fetch(a.href)).arrayBuffer())));
  assert.deepEqual(bytes,Array.from(recordingBytes(1)));
  await page.tap('#share');
  assert.deepEqual(await page.evaluate(async () => Array.from(new Uint8Array(await sharedFile.arrayBuffer()))),bytes);
  await page.context().close();
  console.log('通過：長錄保留原始數據並列修補後結果，一般測試錄影回放與匯出已修補');
}

async function recordingTrials({noManualFrame = false, long = false} = {}) {
  const { page } = await open('trials');
  await page.setViewportSize({width:402,height:noManualFrame || long ? 660 : 874});
  await start(page);
  await page.fill('#smooth','23');
  await page.fill('#eye','17');
  await page.click('#toggle');
  const shortButton = page.getByRole('button',{name:'錄影對照測試',exact:true});
  const longButton = page.getByRole('button',{name:'長時間錄影測試',exact:true});
  assert.ok(await shortButton.isVisible() && await longButton.isVisible());
  const button = long ? longButton : shortButton;
  await page.evaluate(skip => {
    const canvas = document.querySelector('#preview');
    const capture = canvas.captureStream.bind(canvas);
    window.captures = [];
    window.trials = [];
    window.manualFrames = 0;
    window.progressLog = [];
    const status = document.querySelector('#trial-progress');
    new MutationObserver(() => progressLog.push(status.innerText)).observe(status,{childList:true});
    window.sourceStream = document.querySelector('#source').srcObject;
    canvas.captureStream = (...args) => {
      const stream = capture(...args), [track] = stream.getVideoTracks();
      captures.push({args,track});
      if (args[0] === 0) {
        const request = track.requestFrame?.bind(track);
        track.requestFrame = skip ? undefined : () => { manualFrames++; request(); };
      }
      return stream;
    };
    window.MediaRecorder = class extends MediaRecorder {
      start(...args) {
        const [track] = this.stream.getVideoTracks();
        trials.push({args,track,started:performance.now(),rate:options.videoBitsPerSecond,audioRate:options.audioBitsPerSecond,type:options.mimeType,
          ready:__beauty.diagnostics()['空結果次數'] > 0,
          camera:!captures.some(c => c.track === track),audio:this.stream.getAudioTracks().length,
          progress:document.querySelector('#trial-progress').innerText,
          smooth:document.querySelector('#smooth').value,eye:document.querySelector('#eye').value});
        super.start(...args);
      }
      stop() {
        trials.at(-1).stopped = performance.now();
        super.stop();
      }
    };
  },noManualFrame);
  await button.tap();
  assert.ok(await shortButton.isDisabled() && await longButton.isDisabled() && await page.isDisabled('#record'));
  await page.locator('#trial-report').filter({hasText:long ? /L2\. / : /G\. /}).waitFor({timeout:60000});
  const report = await page.innerText('#trial-report');
  assert.ok(report.startsWith('beauty-spike v11 · '+await page.evaluate(() => navigator.userAgent)));
  for (const [key,value] of Object.entries(reportedAudio)) {
    assert.ok(report.split('\n')[0].includes(key+': '+value),key);
  }
  assert.doesNotMatch(report,/private-marker/);
  const sections = report.split(/\n\n(?=(?:[A-G]|L[12])\. )/).slice(1);
  assert.equal(sections.length,long ? 2 : 7,report);
  for (const [i,section] of sections.entries()) {
    assert.equal(section.split('.')[0],long ? 'L'+(i+1) : 'ABCDEFG'[i]);
    if (i===5 && noManualFrame) {
      assert.match(section,/不支援/);
      continue;
    }
    assert.match(section,/draw 次數: [1-9]/);
    assert.match(section,/rVFC 回呼數: [1-9]/);
    assert.match(section,/Blob 大小 \(bytes\): [1-9]/);
    assert.match(section,/Blob type: video\//);
    assert.match(section,/recorder error: 無/);
    if (/Blob type: video\/mp4/.test(section)) {
      assert.match(section,/影像 sample 數: [1-9]/);
      assert.match(section,/直方圖/);
      if (long) {
        assert.match(section,/fragment 數: \d+/);
        assert.match(section,/平均 fps（實錄）: [\d.]+/);
        assert.match(section,/異常 duration 數: \d+/);
        assert.match(section,/修補後異常 duration 數: \d+（修補 \d+ 筆）/);
        const total = Number(section.match(/影像 sample 數: (\d+)/)[1]);
        const bins = section.match(/每 10 秒一段的 sample 數: 0–2 秒 (\d+) · 區間外: (\d+)/);
        assert.ok(bins && Number(bins[1]) > 0,section);
        assert.equal(Number(bins[1])+Number(bins[2]),total);
      }
    } else assert.match(section,/非 MP4，略過解析/);
  }
  const info = await page.evaluate(() => ({
    rates:captures.map(c => c.args), starts:trials.map(t => t.args),
    raw:trials.filter(t => t.camera).length, last:trials.at(-1).camera,
    settings:trials.every(t => t.ready && t.smooth==='60' && t.eye==='17' && t.audio===1 &&
      t.type===trials[0].type && t.rate===16000000 && t.audioRate===192000),
    positions:trials.map(t => t.progress.split(' ')[0]),
    tracks:new Set(trials.map(t => t.track)).size,
    stopped:[...captures,...trials].every(t => t.track.readyState==='ended'),
    alive:sourceStream===document.querySelector('#source').srcObject &&
      sourceStream.getTracks().every(t => t.readyState==='live'),
    manualFrames,draws,progressLog,
    rest:trials[1].started-trials[0].stopped,
  }));
  if (long) {
    assert.deepEqual(info.rates,[[],[]]);
    assert.deepEqual(info.starts,[[1000],[]]);
    assert.deepEqual(info.positions,['1/2','2/2']);
    assert.equal(info.raw,0);
    assert.ok(info.rest >= 1990,info.rest);
    for (const label of ['1/2 L1','2/2 L2']) {
      const times = info.progressLog.filter(s => s.startsWith(label+' · 剩下'));
      assert.deepEqual(times,[label+' · 剩下 2 秒',label+' · 剩下 1 秒']);
    }
    assert.equal(await page.innerText('#trial-progress'),'2/2 已完成');
  } else {
    assert.deepEqual(info.rates,[[30],[30],[],[],[60],[0]]);
    assert.deepEqual(info.starts,noManualFrame ? [[1000],[],[1000],[],[],[1000]] :
      [[1000],[],[1000],[],[],[],[1000]]);
    assert.deepEqual(info.positions,(noManualFrame ? [1,2,3,4,5,7] : [1,2,3,4,5,6,7]).map(n => n+'/7'));
    assert.ok(info.last && info.raw===1);
    assert.equal(info.manualFrames,noManualFrame ? 0 : Number(sections[5].match(/draw 次數: (\d+)/)[1]));
  }
  assert.ok(info.settings && info.stopped && info.alive);
  assert.equal(info.tracks,info.starts.length);
  assert.ok(await shortButton.isEnabled() && await longButton.isEnabled());
  assert.equal(await page.inputValue('#smooth'),'23');
  assert.equal(await page.inputValue('#eye'),'17');
  assert.ok(await page.isVisible('#preview') && await page.isEnabled('#record'));
  await page.waitForFunction(n => draws > n+2,info.draws);
  await shot(page,'trial-results');
  const copy = page.getByRole('button',{name:'複製報告',exact:true});
  await copy.tap();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()),report);
  await page.evaluate(() => { navigator.clipboard.writeText = async () => { throw Error('Denied'); }; });
  await copy.tap();
  await page.locator('#trial-progress').filter({hasText:'長按'}).waitFor();
  assert.equal(await page.locator('#trial-report').evaluate(el => getComputedStyle(el).userSelect),'text');
  await page.tap('#record');
  await page.locator('#report').filter({ hasText:/回放尺寸: [1-9]/ }).waitFor();
  assert.match(await page.innerText('#report'),/美膚: 23/);
  await page.context().close();
  console.log('通過：錄影對照、釋放影像軌、複製與手動選取、預覽與一般錄影',
    long ? '長錄 L1/L2、倒數、休息與分段計數' : noManualFrame ? '跳過 F' : '含 F');
}

async function microphoneTests() {
  for (const reason of ['OverconstrainedError','TypeError']) {
    const { page } = await open(reason);
    await start(page,false);
    const requests = await page.evaluate(() => calls);
    assert.deepEqual(requests.map(r => r.audio),[microphone,true]);
    assert.deepEqual(requests[0].video,requests[1].video);
    const fields = await diagnostics(page);
    const expected = { ...reportedAudio };
    if (reason === 'TypeError') expected.channelCount = '未提供';
    for (const [key,value] of Object.entries(expected)) assert.equal(fields[key],String(value),key);
    assert.doesNotMatch(JSON.stringify(fields),/private-marker/);
    const log = JSON.parse(fields['fallback 紀錄']).filter(line => line.includes('麥克風'));
    assert.equal(log.length,1);
    assert.ok(log[0].includes(reason) && log[0].includes('audio: true'));
    await page.click('#record');
    await page.locator('#report').filter({ hasText:/回放尺寸: [1-9]/ }).waitFor();
    assert.deepEqual(await page.evaluate(() => kinds),['audio','video']);
    await page.context().close();
  }
  console.log('通過：麥克風備援可錄影，診斷列出實際設定與缺漏欄位');
}

async function cameraTest() {
  const { page, assets } = await open();
  await math(page);
  await shot(page,'initial');
  await start(page);
  await page.waitForFunction(() => /\d/.test(document.querySelector('#fps').textContent));
  const info = await page.evaluate(() => {
    const v = document.querySelector('#source'), c = document.querySelector('#preview');
    return { call:calls[0], w:v.videoWidth, h:v.videoHeight, cw:c.width, ch:c.height,
      transform:getComputedStyle(c).transform, fit:getComputedStyle(c).objectFit };
  });
  assert.deepEqual(info.call, {
    audio:microphone, video:{ facingMode:'user',width:{ideal:1920},height:{ideal:1080},frameRate:{ideal:30} },
  });
  assert.ok(info.w && info.h && info.w === info.cw && info.h === info.ch);
  assert.equal(info.transform,'matrix(-1, 0, 0, 1, 0, 0)');
  assert.equal(info.fit,'cover');
  for (const ext of ['.mjs','.wasm','.task']) assert.ok(assets.some(([path]) => path.endsWith(ext)));
  assert.ok(assets.every(([path,status]) => path.startsWith('/vendor/mediapipe/') && status === 200));
  const r = await pixels(page);
  assert.ok(r.center.max <= 2 && r.center.peak > 0, JSON.stringify(r));
  await shot(page,'preview');
  await page.click('#toggle');
  await shot(page,'collapsed');
  await page.locator('#preview').evaluate(canvas => {
    const capture = canvas.captureStream.bind(canvas);
    canvas.captureStream = (...args) => {
      window.captureArgs = args;
      return capture(...args);
    };
  });
  await page.click('#record');
  await page.locator('#report').filter({ hasText:/回放尺寸: [1-9]/ }).waitFor();
  const result = await page.evaluate(async () => {
    const save = document.querySelector('#save'), v = document.querySelector('#playback');
    const blob = await (await fetch(save.href)).blob();
    const types = ['video/mp4;codecs=avc1,mp4a','video/mp4;codecs=hvc1,mp4a','video/mp4',
      'video/webm;codecs=vp9,opus','video/webm;codecs=vp8,opus','video/webm'];
    return { size:blob.size, ext:save.download.split('.').pop(), w:v.videoWidth,h:v.videoHeight,
      options, timeslice, kinds, type:types.find(t => MediaRecorder.isTypeSupported(t)) };
  });
  assert.deepEqual(result.kinds,['audio','video']);
  assert.deepEqual(await page.evaluate(() => window.captureArgs),[]);
  assert.equal(result.timeslice,1000);
  assert.equal(result.options.mimeType,result.type);
  assert.equal(result.options.videoBitsPerSecond,16000000);
  assert.equal(result.options.audioBitsPerSecond,192000);
  assert.ok(result.size > 0 && result.w === info.w && result.h === info.h);
  const text = await page.innerText('#report');
  const fields = Object.fromEntries(text.split('\n').map(line => {
    assert.match(line,/^[^:]+: .+$/);
    return line.split(/: (.*)/s);
  }));
  for (const key of ['userAgent','螢幕尺寸','devicePixelRatio','實際 track 寬度','實際 track 高度',
    '實際 track fps','canvas 尺寸','模型載入 (ms)','美膚','眼睛大小','左右分開調','左眼大小','右眼大小',
    '左眼睜開程度','右眼睜開程度','自動對齊','要補的那隻眼','處理格數','平均 fps','最慢一格 (ms)',
    '推論平均 (ms)','繪製平均 (ms)','超過 40 ms 格數','超過 40 ms 比例','沒偵測到臉的格數',
    'blob.type','檔案大小 (bytes)','實際秒數','平均位元率 (Mbps)','回放尺寸']) assert.ok(fields[key], key);
  assert.equal(fields['測試頁版本'],'beauty-spike v11');
  assert.match(fields['迴圈模式'], /^(rAF|rVFC)$/);
  assert.equal(fields['推論次數'],'0');
  assert.equal(fields['降頻倍率'],'1');
  assert.match(fields['推論 delegate'],/^(GPU|CPU)$/);
  assert.equal(fields['回放尺寸'],info.w+'×'+info.h);
  assert.equal(+fields['檔案大小 (bytes)'],result.size);
  assert.ok(+fields['實際秒數'] >= 1.9 && +fields['平均位元率 (Mbps)'] > 0);
  assert.equal(fields['沒偵測到臉的格數'],fields['處理格數']);
  assert.ok(Math.abs(+fields['平均 fps'] - +fields['處理格數'] / +fields['實際秒數']) < .02);
  assert.equal(result.ext,fields['blob.type'].startsWith('video/mp4') ? 'mp4' : 'webm');
  await shot(page,'report');
  await page.click('#copy');
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()),text);
  console.log('通過：純函式、本機模型、假相機、錄影、回放與報告',fields['推論 delegate'],fields['回放尺寸'],result.size);
  await page.context().close();
}

try {
  eyeShapeTests();
  turnedEyeTests();
  narrowEyeTests();
  eyeMotion(1);
  eyeMotion(3);
  eyeTests();
  server.listen(0,'localhost');
  await once(server,'listening');
  origin = 'http://localhost:' + server.address().port;
  const launch = () => chromium.launch({ args: ['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--enable-unsafe-swiftshader'] });
  browser = await launch();
  await panelLayoutTests();
  await shaderTest();
  await eyeSeamTest();
  await newEffectsTest();
  await faceReturnTest();
  await visibilityTest();
  await emptyResultTests();
  await loopTests();
  await inferenceTests();
  await microphoneTests();
  await cameraTest();
  await repairTests();
  await recordingTrials();
  await recordingTrials({noManualFrame:true});
  await recordingTrials({long:true});
  await textureTest();
  console.log('通過：紋理、雙眼與單眼形變、按住看原圖、美膚遮罩與無臉還原');
  // Isolate the frame comparison from earlier WebGL workloads in Chromium's shared GPU process.
  await browser.close();
  browser = await launch();
  await renderTests();
  for (const [mode, message] of Object.entries({
    gl:/WebGL2/, missing:/模型/, denied:/允許.*相機/, insecure:/HTTPS/, capture:/captureStream/, recorder:/MediaRecorder/,
  })) {
    const { page } = await open(mode);
    await page.click('#start');
    await page.locator('#error').filter({ hasText:message }).waitFor();
    if (mode === 'denied') assert.equal(await page.evaluate(() => calls.length),1);
    assert.ok(await page.isDisabled('#record'));
    await page.context().close();
  }
  assert.deepEqual(external,[]);
  assert.deepEqual(errors,[]);
  console.log('通過：六種錯誤提示、零外部請求、無未捕捉例外與非預期 console 錯誤');
} finally {
  await browser?.close();
  server.close();
}
