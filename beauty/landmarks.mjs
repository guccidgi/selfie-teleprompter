// 一律以使用者本人為準。輸入未鏡像，x 小的是右眼、x 大的是左眼。
// 只有 CSS 預覽左右翻轉，使用者的右眼才會顯示在螢幕右側。
// corners 依影像從左到右排列，lids 為上、下眼瞼，outline 和 brow 沿邊界繞一圈。
export const EYES = {
  right: {
    corners: [33, 133], lids: [159, 145],
    outline: [33,7,163,144,145,153,154,155,133,173,157,158,159,160,161,246],
    brow: [46,53,52,65,55,107,66,105,63,70],
  },
  left: {
    corners: [362, 263], lids: [386, 374],
    outline: [263,249,390,373,374,380,381,382,362,398,384,385,386,387,388,466],
    brow: [276,283,282,295,285,336,296,334,293,300],
  },
};
const oval = [10,338,297,332,284,251,389,356,454,323,361,288,397,365,379,378,400,377,152,
  148,176,149,150,136,172,58,132,93,234,127,162,21,54,103,67,109];
const lips = [61,146,91,181,84,17,314,405,321,375,291,409,270,269,267,0,37,39,40,185];

export const ema = (previous, value, alpha) => previous + (value - previous) * alpha;

// Work in source pixels so circles and ratios survive portrait aspect ratios.
function stabilize(raw, previous, width, height) {
  const threshold = Math.max(2, Math.min(width, height) * .012);
  return raw.map(({x, y}, i) => {
    x *= width;
    y *= height;
    const last = previous?.[i];
    if (!last) return { x, y };
    const alpha = Math.min(1, .32 + Math.hypot(x-last.x, y-last.y) / threshold);
    return { x: ema(last.x, x, alpha), y: ema(last.y, y, alpha) };
  });
}

// Project toward the hairline along the face axis, tapering at both temples.
// Keep these derived positions out of the next frame's temporal smoothing.
function extendForehead(points) {
  const top = points[10], chin = points[152];
  const extended = points.slice();
  for (let i = -5; i <= 5; i++) {
    const id = oval[(i + oval.length) % oval.length];
    const weight = .13 * (1 + Math.cos(Math.PI*i/6)) / 2;
    extended[id] = {
      x:points[id].x + (top.x-chin.x)*weight,
      y:points[id].y + (top.y-chin.y)*weight,
    };
  }
  return extended;
}

function measure(points, { corners, lids }, w=1, h=1) {
  const [a,b] = corners.map(i => points[i]);
  const [top,bottom] = lids.map(i => points[i]);
  const width = Math.hypot(b.x*w-a.x*w, b.y*h-a.y*h);
  return {
    x: (a.x+b.x)*w / 2, y: (top.y+bottom.y)*h / 2,
    width, radius: width,
  };
}

const minTargetOpen = .02, minHalfRatio = .70;
const calibrationVersion = 5, maxSize = 1.2;
// Full eyelid gains, from the inner corner outwards. Only eye width is matched.
const fullEyeMatch = {
  upper: [1.6, 1.6, 1.58, 1.5, 1.3],
  lower: [1.2, 1.2, 1.2, 1.2, 1.2],
  tilt: 0,
};
const mean = values => values.reduce((a,b)=>a+b,0)/values.length;
const clamp = (value,min,max) => Math.max(min,Math.min(max,value));

// FaceLandmarker z uses the same scale as x. Keep these lengths separate
// from the projected pixel coordinates used to position the warp.
function measure3D({raw,width,height}, side) {
  function length([a,b]) {
    const p = raw[a], q = raw[b];
    return Math.hypot(q.x*width-p.x*width, q.y*height-p.y*height,
      ((q.z ?? 0)-(p.z ?? 0))*width);
  }
  const span = length(EYES[side].corners), gap = length(EYES[side].lids);
  return {width:span, ratio:span ? gap/span : 0};
}

// Project the bridge onto the cheek-to-cheek axis in source pixels so a
// head tilt or a vertical offset of the bridge doesn't change the split.
function halfWidths({raw, width, height}) {
  const point = i => ({x:raw[i].x*width,y:raw[i].y*height});
  const right = point(234), bridge = point(168), left = point(454);
  const {x,y} = axis(right,left);
  const along = (a,b) => (b.x-a.x)*x + (b.y-a.y)*y;
  return {right:along(right,bridge),left:along(bridge,left)};
}

function sampleEyes(frame, side, target) {
  const reference = side === 'left' ? 'right' : 'left';
  const other = measure3D(frame,reference);
  const half = halfWidths(frame);
  const halfRatio = Math.min(half.left,half.right) / Math.max(half.left,half.right);
  const widthRatio = target.width / other.width;
  let reason = '';
  if (!(halfRatio >= minHalfRatio)) reason = '臉太側';
  else if (!Number.isFinite(other.ratio) || other.ratio <= .09) reason = '基準眼閉合';
  else if (!(target.width > 0) || !Number.isFinite(target.ratio) || target.ratio <= minTargetOpen) reason = '被補眼量不到';
  else if (widthRatio < .5 || widthRatio > 2) reason = '寬度比超出範圍';
  return {widthRatio,halfRatio,targetOpen:target.ratio,referenceOpen:other.ratio,reason};
}

function median(values) {
  values.sort((a,b) => a-b);
  const mid = Math.floor(values.length/2);
  return values.length%2 ? values[mid] : (values[mid-1]+values[mid])/2;
}

function calibrateEyes(samples) {
  const widthGain = median(samples.map(s => 1/s.widthRatio));
  // Match at most the reference width. Never shrink an already wider eye.
  return {version:calibrationVersion,count:samples.length,size:clamp(widthGain,1,maxSize),
    baseline:median(samples.map(s => s.targetOpen))};
}

export function validEyeMatch(value) {
  return value?.version === calibrationVersion && Number.isInteger(value.count) && value.count > 0 &&
    Number.isFinite(value.baseline) && value.baseline > minTargetOpen &&
    Number.isFinite(value.size) && value.size >= 1 && value.size <= maxSize;
}

// Keep calibration independent of face visibility and the transient blink ramp.
function createEyeMatch({load, save}) {
  let state, start, samples, blinkStep;
  function reset(side) {
    state = null;
    samples = [];
    blinkStep = undefined;
    if (side) save?.(side,null);
  }
  function update(side, frame, now, fresh) {
    if (!side) {
      if (state) reset();
      return;
    }
    if (state?.side !== side) {
      reset();
      const saved = load?.(side);
      start = now;
      state = validEyeMatch(saved) ?
        { side, ...saved, state:'locked' } :
        { side, size:1, count:0, state:'measuring' };
    }
    const target = frame && measure3D(frame,side);
    if (state.state === 'measuring') {
      const elapsed = now-start;
      if (fresh && target && elapsed <= 6000) {
        const sample = sampleEyes(frame,side,target);
        state.lastSample = sample;
        if (!sample.reason) state.count = samples.push(sample);
      }
      if (elapsed >= 6000 || (elapsed >= 1500 && state.count >= 12)) {
        if (!state.count) state.state = 'empty';
        else {
          const fixed = calibrateEyes(samples);
          state = { ...state, ...fixed, state:'locked', finished:now };
          save?.(side,fixed);
        }
        samples = [];
      }
    }
    if (!target || state.state !== 'locked') return;
    // Fade only the lids over six frames. Blinking does not change eye width.
    const goal = target.ratio < state.baseline * .45 ? 0 : 6;
    blinkStep ??= goal;
    blinkStep += Math.sign(goal-blinkStep);
    return {size:state.size,fade:blinkStep/6};
  }
  return { update, reset, get calibration() { return state; } };
}

// Smooth only the eye warp. Signed steps cancel out in jitter, while sustained
// motion in one direction makes |velocity| approach speed at any eye scale.
function smoothEye(last, eye) {
  const next = {};
  for (const key of ['x','y','radius']) {
    const value = eye[key], prev = last?.[key];
    const step = value - (prev?.raw ?? value);
    const velocity = ema(prev?.velocity ?? 0,step,.18);
    const speed = ema(prev?.speed ?? 0,Math.abs(step),.18);
    const direction = speed ? Math.abs(velocity)/speed : 0;
    const delta = value - (prev?.filtered ?? value);
    // Follow large jumps immediately, including abrupt changes in direction.
    const alpha = Math.min(1, .09 + Math.max(0,(direction-.25)*1.4,(Math.abs(delta)-3.5)*.25));
    next[key] = { raw:value, velocity, speed, filtered:value - (1-alpha)*delta };
  }
  return next;
}

function falloff(r,span) {
  const t = clamp((1-r)/span,0,1);
  return t*t*t*(10+t*(6*t-15));
}

// CPU reference for the shader's inverse mapping.
export function inverseEye(p, eye, scale) {
  const {size,open,upper,lower,tilt} = scale;
  const dx = p.x-eye.x, dy = p.y-eye.y;
  const distance = Math.hypot(dx,dy);
  if (distance >= eye.radius) return p;
  const r = distance / eye.radius, weight = falloff(r,.7);
  if (upper) {
    const [a,b,c,d] = scale.basis;
    const x = dx*a+dy*b, y = dx*c+dy*d;
    const angle = tilt*Math.PI/180, turn = falloff(r,.5);
    const cs = (Math.cos(angle)-1)*turn, sn = Math.sin(angle)*turn;
    const u = (x+cs*x+sn*y)*ema(1,1/size,weight);
    const v = y+cs*y-sn*x;
    const pos = clamp(u/eye.radius/.15+2,0,4);
    const i = Math.min(3,Math.floor(pos)), f = pos-i;
    const z = clamp((Math.abs(v)/eye.radius-.19)/.32,0,1);
    const at = gains => ema(ema(gains[i],gains[i+1],f*f*(3-2*f)),gains[2],z*z*(3-2*z));
    const t = clamp((v/eye.radius+.01)/.02,0,1);
    const gain = ema(at(lower),at(upper),t*t*(3-2*t));
    const h = v*ema(1,1/(size*gain),weight);
    return {x:p.x+a*(u-x)+c*(h-y),y:p.y+b*(u-x)+d*(h-y)};
  }
  return {
    x: p.x + dx * (1/size - 1) * weight,
    y: p.y + dy * (1/(size*open) - 1) * weight,
  };
}

// Two strips in source pixels, from the bridge outwards. Each row is
// (upper.x, upper.y, lower.x, lower.y), with one extra row for the tip.
function browGeometry(points) {
  const bands = new Float32Array(2*10*4);
  function strip(ids,base) {
    let length = 0, x, y, dx, dy, segment;
    for (let i=0;i<5;i++) {
      const top = points[ids[5+i]], bottom = points[ids[4-i]];
      const j = base+i*8;
      bands[j] = top.x;
      bands[j+1] = top.y;
      bands[j+2] = bottom.x;
      bands[j+3] = bottom.y;
      const cx = (top.x+bottom.x)/2, cy = (top.y+bottom.y)/2;
      if (i) {
        dx = cx-x;
        dy = cy-y;
        segment = Math.hypot(dx,dy);
        length += segment;
      }
      x = cx;
      y = cy;
    }
    // Catmull-Rom midpoints soften the four bends without widening the head.
    for (let i=0;i<4;i++) for (let k=0;k<4;k++) {
      const j = base+i*8+k;
      bands[j+4] = (9*(bands[j]+bands[j+8])-bands[i ? j-8 : j]-bands[i<3 ? j+16 : j+8])/16;
    }
    const scale = .14*length/Math.max(segment,1);
    bands[base+36] = bands[base+38] = x+dx*scale;
    bands[base+37] = bands[base+39] = y+dy*scale;
    return length;
  }
  return { bands, right:strip(EYES.right.brow,0), left:strip(EYES.left.brow,40) };
}

// Shared by the warp and the panel, including the combined 1.4x cap.
export function eyeScales(options, name, fixed) {
  const {split,eye=0,matchStrength=100} = options;
  const size = 1 + .25 * (split ? options[name].size : eye) / 100;
  const amount = matchStrength/100;
  if (!fixed) return {size,open:1+.30*(split ? options[name].open : 0)/100};
  const blend = amount*(fixed.fade ?? 1);
  const apply = g => 1+(g-1)*blend;
  const upper = fullEyeMatch.upper.map(apply);
  return {size:Math.min(1.4,(1+(fixed.size-1)*amount)*size),open:mean(upper),
    upper,lower:fullEyeMatch.lower.map(apply),tilt:fullEyeMatch.tilt};
}

export function createTracker(store = {}) {
  const matchEyes = createEyeMatch(store);
  let points, filtered, eyes, brows, lastWidth, lastHeight, motion = {};
  // Compare coordinates, not array identity. A detector may recycle its buffers.
  const xy = new Float64Array(478*2);
  function track(raw, width, height, options, now = performance.now(), fresh = true) {
    const { smooth, match, side, cheek, folds, forehead, chin } = options;
    const target = match && options.matchStrength !== 0 ? side : undefined;
    if (!raw?.length || options.compare) {
      points = filtered = eyes = brows = null;
      motion = {};
      matchEyes.update(target,null,now,false);
      return null;
    }
    const resized = width !== lastWidth || height !== lastHeight;
    const changed = !points || resized || raw.some((p,i) => p.x !== xy[2*i] || p.y !== xy[2*i+1]);
    if (changed) {
      raw.forEach((p,i) => { xy[2*i] = p.x; xy[2*i+1] = p.y; });
      lastWidth = width;
      lastHeight = height;
      eyes = { left:measure(raw,EYES.left,width,height), right:measure(raw,EYES.right,width,height) };
      if (resized) motion = {};
      filtered = stabilize(raw, resized ? null : filtered, width, height);
      points = extendForehead(filtered);
      brows = null;
    }
    // Depth may change even with identical projected coordinates.
    const scale = matchEyes.update(target,target && {raw,width,height},now,fresh);
    function params(name) {
      const fixed = name===target && scale;
      let center = eyes[name], basis;
      if (name===target) {
        const [a,b] = EYES[name].corners;
        const [inner,outer] = name==='left' ? [a,b] : [b,a];
        center = {...center,y:(raw[outer].y+raw[inner].y)*height/2};
        const {x,y} = axis(points[inner],points[outer]);
        const sign = name==='left' ? 1 : -1;
        basis = [x,y,sign*y,-sign*x];
      }
      if (!motion[name] || fresh) motion[name] = smoothEye(motion[name],center);
      const {x,y,radius} = motion[name];
      return {
        ...measure(points,EYES[name]), x:x.filtered, y:y.filtered, radius:radius.filtered,
        basis, ...eyeScales(options,name,fixed),
      };
    }
    if (options.brow) brows ??= browGeometry(points);
    return { points, smooth, cheek, folds, forehead, chin, brows:options.brow ? brows : null,
      left: params('left'), right: params('right') };
  }
  track.recalibrate = matchEyes.reset;
  Object.defineProperty(track, 'calibration', { get:() => matchEyes.calibration });
  return track;
}

// This transparent layer shares the preview's CSS mirror, never its captureStream.
export function drawPoints(layer, points, width, height) {
  layer.hidden = !points;
  if (!points) return;
  if (layer.width !== width || layer.height !== height) {
    layer.width = width;
    layer.height = height;
  }
  const ctx = layer.getContext('2d');
  ctx.clearRect(0,0,width,height);
  const radius = Math.max(2, Math.min(width,height) / 175);
  function dots(ids, color) {
    ctx.beginPath();
    for (const i of ids) {
      const {x,y} = points[i];
      ctx.moveTo(x+radius,y);
      ctx.arc(x,y,radius,0,2*Math.PI);
    }
    ctx.strokeStyle = '#000a';
    ctx.lineWidth = radius*.65;
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.fill();
  }
  dots(oval, '#fff');
  dots(EYES.left.outline, '#72f2c9');
  dots(EYES.right.outline, '#ffcf65');
}

// The horizontal face axis follows roll. Each cheek uses its own projected
// distances so the far side shrinks as the head turns.
function distance(a,b) { return Math.hypot(a.x-b.x,a.y-b.y); }
function axis(a,b) {
  const width = Math.max(1,distance(a,b));
  return {x:(b.x-a.x)/width, y:(b.y-a.y)/width, width};
}

export function shapeGeometry(p) {
  const right = measure(p,EYES.right), left = measure(p,EYES.left);
  const {x,y,width} = axis(p[234],p[454]);
  function cheek(eye, lid, mouth, edge, sign) {
    const outward = sign * distance(eye,p[edge]) * .23;
    const down = distance(eye,p[mouth]) * .45;
    const center = {x:eye.x+x*outward-y*down, y:eye.y+y*outward+x*down};
    const radius = Math.min(.19*width,.91*distance(center,p[lid]),
      .85*distance(center,p[mouth]),.86*distance(center,p[edge]));
    return {...center, radius};
  }
  const jaw = axis(p[150],p[379]);
  const tip = p[152];
  const depth = (tip.y-(p[150].y+p[379].y)*.5)*jaw.x - (tip.x-(p[150].x+p[379].x)*.5)*jaw.y;
  return {
    x,y,width, right:cheek(right,145,61,234,-1), left:cheek(left,374,291,454,1),
    jaw, tip, depth:Math.max(1,depth),
  };
}

// Only the mask uses a smaller texture. Expand the exclusions before feathering.
export function paintMask(ctx, points, width, height, feather) {
  ctx.setTransform(ctx.canvas.width / width, 0, 0, ctx.canvas.height / height, 0, 0);
  ctx.fillStyle = 'black';
  ctx.fillRect(0, 0, width, height);
  function polygon(ids, color, expand = 0) {
    ctx.beginPath();
    for (const i of ids) ctx.lineTo(points[i].x, points[i].y);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
    if (expand) {
      ctx.strokeStyle = color;
      ctx.lineJoin = 'round';
      ctx.lineWidth = expand * 2;
      ctx.stroke();
    }
  }
  // R = skin, G = folds, B = forehead. Paint all three on each landmark
  // update, independent of slider values, for one cached texture upload.
  const {x,y,width:span} = axis(points[234],points[454]);
  polygon(oval, 'red');
  ctx.save();
  ctx.clip();
  ctx.globalCompositeOperation = 'lighter';
  const brow = {x:(points[105].x+points[334].x)/2, y:(points[105].y+points[334].y)/2};
  const top = points[10];
  const fade = ctx.createLinearGradient(top.x,top.y,brow.x,brow.y);
  fade.addColorStop(0,'black');
  fade.addColorStop(.18,'blue');
  fade.addColorStop(.78,'blue');
  fade.addColorStop(1,'black');
  ctx.fillStyle = fade;
  ctx.fillRect(0,0,width,height);
  // The oval is still the current path. Inset the forehead at the hairline.
  ctx.globalCompositeOperation = 'source-over';
  ctx.lineWidth = .036*span;
  ctx.strokeStyle = 'red';
  ctx.stroke();
  ctx.globalCompositeOperation = 'lighter';

  function fold(wing, lip, sign) {
    const start = points[wing], end = points[lip];
    const offset = sign * span;
    ctx.beginPath();
    ctx.moveTo(start.x+x*offset*.033, start.y+y*offset*.033);
    ctx.quadraticCurveTo((start.x+end.x)*.5+x*offset*.071, (start.y+end.y)*.5+y*offset*.071,
      end.x+x*offset*.041, end.y+y*offset*.041);
    ctx.lineCap = 'round';
    ctx.strokeStyle = 'rgb(0 64 0)';
    for (const weight of [.13,.105,.08,.055]) {
      ctx.lineWidth = weight*span;
      ctx.stroke();
    }
  }
  fold(98,61,-1);
  fold(327,291,1);
  // Exclude the nostril edges from the fold channel.
  ctx.globalCompositeOperation = 'source-over';
  polygon([98,2,327], 'red', span*.024);
  ctx.restore();
  polygon(lips, 'black', feather);
  for (const eye of Object.values(EYES)) {
    polygon(eye.outline, 'black', feather);
    polygon(eye.brow, 'black', feather);
  }
}
