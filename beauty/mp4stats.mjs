// Inspect decode timestamps in track ticks. Never decode or copy an mdat payload.
const u32 = (view, offset) => view.getUint32(offset);
const u64 = (view, offset) => u32(view,offset) * 2**32 + u32(view,offset+4);
const tag = (view, offset) => String.fromCharCode(...new Uint8Array(view.buffer,view.byteOffset+offset,4));

function boxHeader(view,pos,remaining) {
  let size = u32(view,pos), header = 8;
  if (size === 1) {
    size = u64(view,pos+8);
    header = 16;
  } else if (size === 0) size = remaining;
  if (size < header || size > remaining) throw Error('Invalid box');
  return {size,header,type:tag(view,pos+4)};
}

// At 16 Mbps a minute is about 120 MB. Only read the top-level headers and
// timing boxes into JS memory, skipping the encoded audio and video by size.
async function metadata(blob, firstHeader) {
  const parts = [];
  for (let pos = 0; pos+8 <= blob.size;) {
    const view = pos === 0 ? firstHeader : new DataView(await blob.slice(pos,pos+16).arrayBuffer());
    const {size,type} = boxHeader(view,0,blob.size-pos);
    if (type === 'ftyp' || type === 'moov' || type === 'moof')
      parts.push(blob.slice(pos,pos+size));
    pos += size;
  }
  return new Blob(parts).arrayBuffer();
}

function* boxes(view, type) {
  for (let pos = 0; pos+8 <= view.byteLength;) {
    const {size,header,type:name} = boxHeader(view,pos,view.byteLength-pos);
    if (name === type)
      yield new DataView(view.buffer,view.byteOffset+pos+header,size-header);
    pos += size;
  }
}
const first = (view,type) => boxes(view,type).next().value;
// mvhd, mdhd and tkhd start with version/flags and two creation/modification times.
const afterDates = view => view.getUint8(0) === 1 ? 20 : 12;
function clock(view) {
  if (!view) return {};
  const pos = afterDates(view), scale = u32(view,pos);
  const long = view.getUint8(0) === 1;
  const duration = long ? u64(view,pos+4) : u32(view,pos+4);
  const unknown = duration === (long ? 2**64-1 : 0xffffffff);
  return {scale,seconds:scale && !unknown ? duration/scale : null};
}

function readRun(run, fallback, add) {
  const flags = u32(run,0), count = u32(run,4);
  let pos = 8 + (flags & 1 ? 4 : 0) + (flags & 4 ? 4 : 0);
  // Size, flags and composition time (signed in v1) don't affect decode time.
  const skip = (flags & 0x200 ? 4 : 0) + (flags & 0x400 ? 4 : 0) + (flags & 0x800 ? 4 : 0);
  for (let i=0; i<count; i++) {
    if (flags & 0x100) {
      add(u32(run,pos));
      pos += 4;
    } else add(fallback);
    pos += skip;
  }
}

function inspect(root, movie, track, media, windowSeconds) {
  const {scale,seconds} = clock(first(media,'mdhd'));
  if (!scale) throw Error('Invalid timescale');
  const header = first(track,'tkhd');
  const id = header && u32(header,afterDates(header));
  const mvex = first(movie,'mvex');
  let defaultDuration;
  if (mvex) for (const trex of boxes(mvex,'trex')) {
    if (u32(trex,4) === id) defaultDuration = u32(trex,12);
  }

  const timeline = [], anomalies = [], counts = new Map();
  // Size the report from the requested recording window, never a damaged duration.
  const samplesPer10s = Array(Math.ceil(windowSeconds/10)).fill(0);
  let outsideWindow = 0;
  let time = 0, start, last, fragments = 0, over50 = 0, over80 = 0, maxMs = 0;
  function add(duration) {
    // Limit expansion of corrupt run counts, including zero-byte default runs.
    if (duration == null || timeline.length >= 1_000_000) throw Error('Invalid sample run');
    start ??= time;
    if (windowSeconds) {
      const ticks = time-start;
      if (ticks < 0 || ticks >= windowSeconds*scale) outsideWindow++;
      else samplesPer10s[Math.floor(ticks/(10*scale))]++;
    }
    const at = time/scale;
    if (last != null) {
      const ms = (time-last)*1000/scale, bucket = Math.round(ms);
      counts.set(bucket,(counts.get(bucket) || 0)+1);
      if (ms > 50) over50++;
      if (ms > 80) over80++;
      maxMs = Math.max(maxMs,ms);
    }
    timeline.push(at);
    if (duration > scale || duration <= 0)
      anomalies.push({sample:timeline.length,at,duration:duration/scale});
    last = time;
    time += duration;
  }

  const minf = first(media,'minf'), table = minf && first(minf,'stbl');
  const stts = table && first(table,'stts');
  if (stts) {
    const entries = u32(stts,4);
    for (let i=0; i<entries; i++) {
      const count = u32(stts,8+8*i), delta = u32(stts,12+8*i);
      for (let j=0; j<count; j++) add(delta);
    }
  }
  for (const moof of boxes(root,'moof')) {
    fragments++;
    for (const traf of boxes(moof,'traf')) {
      const tfhd = first(traf,'tfhd');
      if (!tfhd || u32(tfhd,4) !== id) continue;
      const flags = u32(tfhd,0);
      const pos = 8 + (flags & 1 ? 8 : 0) + (flags & 2 ? 4 : 0);
      const fallback = flags & 8 ? u32(tfhd,pos) : defaultDuration;
      const tfdt = first(traf,'tfdt');
      // A bad final duration in one fragment must not shift the next fragment.
      if (tfdt) time = tfdt.getUint8(0) === 1 ? u64(tfdt,4) : u32(tfdt,4);
      for (const run of boxes(traf,'trun')) readRun(run,fallback,add);
    }
  }
  const span = (time-start)/scale;
  return {
    fragments, samples:timeline.length, timeline, endSeconds:time/scale,
    samplesPer10s, outsideWindow,
    fps:span>0 ? timeline.length/span : null,
    histogram:[...counts].sort(([a,n],[b,m]) => m-n || a-b).slice(0,8),
    over50, over80, maxMs, anomalies,
    mvhdSeconds:clock(first(movie,'mvhd')).seconds ?? null, mdhdSeconds:seconds,
  };
}

export async function mp4Stats(input, {windowSeconds=0} = {}) {
  const skip = {message:'非 MP4，略過解析'};
  let identified = false;
  try {
    const isBlob = input instanceof Blob;
    const head = new DataView(isBlob ? await input.slice(0,16).arrayBuffer() : input);
    identified = head.byteLength >= 8 && tag(head,4) === 'ftyp';
    const root = isBlob ? new DataView(await metadata(input,head)) : head;
    const movie = first(root,'moov');
    if (!identified && !movie) return skip;
    identified = true;
    for (const track of boxes(movie,'trak')) {
      const media = first(track,'mdia');
      const handler = media && first(media,'hdlr');
      if (handler && tag(handler,8) === 'vide') return inspect(root,movie,track,media,windowSeconds);
    }
    return {message:'MP4 找不到影像軌'};
  } catch {
    return identified ? {message:'MP4 時間資訊不完整，無法解析'} : skip;
  }
}
