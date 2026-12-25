// ISO BMFF box readers shared with the test page's timing inspector.
export const u32 = (view, offset) => view.getUint32(offset);
export const u64 = (view, offset) => u32(view,offset) * 2**32 + u32(view,offset+4);
export const tag = (view, offset) => String.fromCharCode(...new Uint8Array(view.buffer,view.byteOffset+offset,4));

function boxSize(length, header, remaining) {
  const size = length === 0 && header === 8 ? remaining : length;
  if (size < header || size > remaining || !Number.isSafeInteger(size)) throw Error('Invalid box');
  return size;
}

// Never read ahead into an mdat, even by eight bytes for a possible large size.
export async function* topLevel(blob, firstHeader) {
  for (let pos=0; pos<blob.size;) {
    const head = firstHeader && !pos ? firstHeader : new DataView(await blob.slice(pos,pos+8).arrayBuffer());
    let length = u32(head,0), header = 8;
    if (length === 1) {
      length = u64(new DataView(await blob.slice(pos+8,pos+16).arrayBuffer()),0);
      header = 16;
    }
    const size = boxSize(length,header,blob.size-pos);
    yield {type:tag(head,4),pos,size,header};
    pos += size;
  }
}

// Child views retain their offsets in the current moov/moof body.
export function* boxes(view,type,...path) {
  for (let pos=0; pos<view.byteLength;) {
    const length = u32(view,pos), header = length === 1 ? 16 : 8;
    const size = boxSize(length === 1 ? u64(view,pos+8) : length,header,view.byteLength-pos);
    if (tag(view,pos+4) === type) {
      const body = new DataView(view.buffer,view.byteOffset+pos+header,size-header);
      if (path.length) yield* boxes(body,...path);
      else yield body;
    }
    pos += size;
  }
}

export function runLayout(run) {
  const flags = u32(run,0), count = u32(run,4);
  // v0/v1 have the same field widths. Only composition offset signedness changes.
  const start = 8 + (flags & 1 ? 4 : 0) + (flags & 4 ? 4 : 0);
  const duration = !!(flags & 0x100);
  const stride = (duration ? 4 : 0) + (flags & 0x200 ? 4 : 0) +
    (flags & 0x400 ? 4 : 0) + (flags & 0x800 ? 4 : 0);
  if (flags & ~0x01000f05 || start + count*stride !== run.byteLength) throw Error('Invalid trun');
  return {count,start,stride,duration};
}

export function defaultDurationOffset(tfhd) {
  const flags = u32(tfhd,0);
  // Skip track ID, optional base data offset (64 bits) and description index.
  const pos = 8 + (flags & 1 ? 8 : 0) + (flags & 2 ? 4 : 0);
  const end = pos + (flags & 8 ? 4 : 0) + (flags & 16 ? 4 : 0) + (flags & 32 ? 4 : 0);
  if (flags & ~0x3003b || end !== tfhd.byteLength) throw Error('Invalid tfhd');
  return flags & 8 ? pos : null;
}

function scanMovie(movie, check) {
  for (const stts of boxes(movie,'trak','mdia','minf','stbl','stts')) {
    const entries = u32(stts,4);
    if (u32(stts,0) || 8 + entries*8 !== stts.byteLength) throw Error('Invalid stts');
    // Each entry holds sample_count followed by sample_delta.
    for (let i=0; i<entries; i++) check(stts,12+i*8);
  }
}

function scanFragment(fragment, check) {
  for (const traf of boxes(fragment,'traf')) {
    for (const tfhd of boxes(traf,'tfhd')) {
      const pos = defaultDurationOffset(tfhd);
      if (pos !== null) check(tfhd,pos);
    }
    for (const run of boxes(traf,'trun')) {
      const {count,start,stride,duration} = runLayout(run);
      if (!duration) continue;
      for (let i=0; i<count; i++) check(run,start+i*stride);
    }
  }
}

// Patch wrapped negative ticks only. Count fields, not samples sharing a default.
export async function repairMp4(blob) {
  const original = {blob,repaired:0};
  try {
    if (blob.type && !/^(video|audio|application)\/mp4(?:;|$)/i.test(blob.type)) return original;
    const offsets = [];
    let sawMovie = false;
    for await (const {type,pos,size,header} of topLevel(blob)) {
      if (pos === 0 && type !== 'ftyp') return original;
      if (type !== 'moof' && type !== 'moov') continue;
      // Reject a wildly oversized timing box before allocating on the phone.
      if (size > 16*1024*1024) return original;
      const base = pos+header;
      const body = new DataView(await blob.slice(base,pos+size).arrayBuffer());
      if (body.byteLength !== size-header) return original;
      const scan = type === 'moov' ? scanMovie : scanFragment;
      if (type === 'moov') sawMovie = true;
      scan(body,(view,at) => {
        if (u32(view,at) >= 0x80000000) offsets.push(base+view.byteOffset+at);
      });
    }
    if (!sawMovie || !offsets.length) return original;

    // Assemble only after the last box validates. Leave large media slices opaque.
    const parts = [], tick = Uint8Array.of(0,0,0,1);
    let from = 0;
    for (const at of offsets.sort((a,b) => a-b)) {
      parts.push(blob.slice(from,at),tick);
      from = at+4;
    }
    parts.push(blob.slice(from));
    return {blob:new Blob(parts,{type:blob.type}),repaired:offsets.length};
  } catch {
    return original;
  }
}
