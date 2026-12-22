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

function measure(points, { corners, lids }) {
  const [a,b] = corners.map(i => points[i]);
  const [top,bottom] = lids.map(i => points[i]);
  const width = Math.hypot(b.x-a.x, b.y-a.y);
  const height = Math.hypot(top.x-bottom.x, top.y-bottom.y);
  return {
    x: (a.x+b.x) / 2, y: (top.y+bottom.y) / 2,
    width, ratio: width ? height / width : 0, radius: width,
  };
}

const unit = { size: 1, open: 1 };
export function matchEyes(points, side, previous) {
  const result = { left: unit, right: unit };
  const target = measure(points, EYES[side]);
  const other = measure(points, EYES[side === 'left' ? 'right' : 'left']);
  if (!target.width || !other.width || Math.max(target.ratio, other.ratio) < .09) {
    return previous ?? result;
  }
  const compensate = (key, ratio) => {
    const value = Math.min(1.4, Math.max(1, ratio));
    return previous ? ema(previous[side][key], value, .28) : value;
  };
  result[side] = {
    size: compensate('size', other.width / target.width),
    open: compensate('open', other.ratio / Math.max(.001, target.ratio)),
  };
  return result;
}

// CPU reference for the shader's inverse mapping. Keep full scale over the lids.
export function inverseEye(p, eye, { size, open }) {
  const dx = p.x-eye.x, dy = p.y-eye.y;
  const distance = Math.hypot(dx,dy);
  if (distance >= eye.radius) return p;
  const t = Math.max(0, (distance / eye.radius - .7) / .3);
  const weight = 1 - t*t*(3-2*t);
  return {
    x: p.x + dx * (1/size - 1) * weight,
    y: p.y + dy * (1/(size*open) - 1) * weight,
  };
}

export function createTracker() {
  let points, filtered, lastSide, previous, lastWidth, lastHeight;
  // Compare coordinates, not array identity. A detector may recycle its buffers.
  const xy = new Float64Array(478*2);
  return (raw, width, height, options) => {
    const { smooth, eye, split, match, side, left, right } = options;
    const manual = split && (left.size || right.size || left.open || right.open);
    if (!raw?.length || options.compare || !(options.showPoints || smooth || match || (split ? manual : eye))) {
      points = filtered = previous = null;
      return null;
    }
    const resized = width !== lastWidth || height !== lastHeight;
    const changed = !points || resized || raw.some((p,i) => p.x !== xy[2*i] || p.y !== xy[2*i+1]);
    if (changed) {
      raw.forEach((p,i) => { xy[2*i] = p.x; xy[2*i+1] = p.y; });
      lastWidth = width;
      lastHeight = height;
      filtered = stabilize(raw, resized ? null : filtered, width, height);
      points = extendForehead(filtered);
    }
    if (lastSide !== side || !match) previous = null;
    lastSide = side;
    const scales = match && matchEyes(points, side, previous);
    if (match) previous = scales;
    function params(name) {
      const control = options[name];
      const scale = match ? scales[name] : {
        size: 1 + .25 * (split ? control.size : eye) / 100,
        open: 1 + .30 * (split ? control.open : 0) / 100,
      };
      return { ...measure(points, EYES[name]), ...scale };
    }
    return { points, smooth, left: params('left'), right: params('right') };
  };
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
  polygon(oval, 'white');
  polygon(lips, 'black', feather);
  for (const eye of Object.values(EYES)) {
    polygon(eye.outline, 'black', feather);
    polygon(eye.brow, 'black', feather);
  }
}
