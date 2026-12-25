import assert from 'node:assert/strict';
import { mp4Stats } from '../beauty/mp4stats.mjs';

import { repairMp4 } from '../mp4repair.mjs';
import { u32, text, box, full, v1, file, movie, recordingBytes } from './mp4-fixture.mjs';

const audio = box('traf',full('tfhd',8,u32(1),u32(1024)),full('trun',0,u32(500)));
const durations = [22,43,22,43,65,95,0,0xffffffff];
const fragmented = file(movie(full('stts',0,u32(0))),
  box('moof',audio,box('traf',full('tfhd',0x20000,u32(7)),full('tfdt',0,u32(1000)),
    full('trun',v1|0xf05,u32(8),u32(900),u32(0),
      durations.flatMap(n => [...u32(n),...u32(330),...u32(0),...u32(-10)])))),
  // The next tfdt restores the clock after the huge unsigned duration.
  box('moof',box('traf',full('tfhd',11,u32(7),u32(0),u32(400),u32(1),u32(33)),
    full('tfdt',v1,u32(0),u32(1292)),full('trun',0,u32(2)),full('trun',0,u32(1)))));
const f = await mp4Stats(new Blob([fragmented]));
assert.equal(f.fragments,2);
assert.equal(f.samples,11);
assert.deepEqual(f.timeline,[1,1.022,1.065,1.087,1.13,1.195,1.29,1.29,1.292,1.325,1.358]);
assert.equal(f.endSeconds,1.391);
assert.equal(f.fps,11/.391);
assert.equal(f.mvhdSeconds,10);
assert.equal(f.mdhdSeconds,4294968);
assert.deepEqual(f.histogram,[[22,2],[33,2],[43,2],[0,1],[2,1],[65,1],[95,1]]);
assert.deepEqual([f.over50,f.over80,f.maxMs],[2,1,95]);
assert.deepEqual(f.anomalies,[{sample:7,at:1.29,duration:0},{sample:8,at:1.29,duration:4294967.295}]);

const flat = await mp4Stats(file(movie(full('stts',0,u32(2),u32(2),u32(40),u32(1),u32(70)))));
assert.deepEqual(flat.timeline,[0,.04,.08]);
assert.deepEqual([flat.fragments,flat.samples,flat.endSeconds,flat.fps],[0,3,.15,20]);
assert.deepEqual(flat.histogram,[[40,2]]);
assert.deepEqual(flat.anomalies,[]);
const defaults = await mp4Stats(file(movie(full('stts',0,u32(0))),
  box('moof',box('traf',full('tfhd',0,u32(7)),full('tfdt',v1,u32(1),u32(704)),full('trun',0,u32(2))))));
assert.deepEqual(defaults.timeline,[4294968,4294968.04]);
assert.equal(defaults.fps,25);

// The first video timestamp is not zero. Keep an empty interval and count a
// sample exactly on a 10 s boundary in the following interval.
const segment = (offset,count,delta) => box('moof',box('traf',
  full('tfhd',8,u32(7),u32(delta)),full('tfdt',0,u32(777+offset)),full('trun',0,u32(count))));
const minute = file(movie(full('stts',0,u32(0))),
  segment(0,250,40),segment(10000,200,50),segment(30000,250,40),
  segment(40000,200,50),segment(50000,125,80),segment(60000,1,40));
const long = await mp4Stats(minute,{windowSeconds:60});
assert.deepEqual(long.samplesPer10s,[250,200,0,250,200,125]);
assert.equal(long.samples,1026);
assert.equal(long.outsideWindow,1);
const broken = file(movie(full('stts',0,u32(0))),segment(0,2,0xffffffff),segment(20000,2,40));
const bounded = await mp4Stats(broken,{windowSeconds:60});
assert.deepEqual(bounded.samplesPer10s,[1,0,2,0,0,0]);
assert.equal(bounded.outsideWindow,1);
assert.equal(bounded.anomalies.length,2);

// A long take can exceed 100 MB. The Blob path must work without materializing
// the entire recording. Include an extended-size mdat between video fragments.
class SlicedRecording extends Blob {
  arrayBuffer() { throw Error('Whole recording read'); }
}
const clip = new SlicedRecording([file(movie(full('stts',0,u32(0))),segment(0,250,40)),
  Uint8Array.from([...u32(1),...text('mdat'),...u32(0),...u32(16+4096)]),
  new Uint8Array(4096),Uint8Array.from(segment(10000,200,50))]);
const sliced = await mp4Stats(clip,{windowSeconds:20});
assert.deepEqual(sliced.samplesPer10s,[250,200]);
assert.equal(sliced.fragments,2);
// A truncated MP4 still has a recognizable file header.
const truncated = file([...u32(64),...text('moov')]);
assert.equal((await mp4Stats(new Blob([truncated]))).message,'MP4 時間資訊不完整，無法解析');

// A 600 Hz media clock rounds 13/26 ticks to 22/43 ms. The huge final duration
// affects the timeline end, but is not an interval between two sample starts.
const ticks = [13,26,13,26,30,48,38,1,4,5,6,600,0xffffffff];
const clock600 = await mp4Stats(file(box('moov',
  full('mvhd',v1,new Array(16).fill(0),u32(600),u32(1),u32(800)),
  box('trak',full('tkhd',0,u32(0),u32(0),u32(2)),
    box('mdia',full('hdlr',0,u32(0),text('vide')),full('mdhd',0,u32(0),u32(0),u32(600),u32(0))))),
  box('moof',box('traf',full('tfhd',0,u32(2)),
    full('trun',0x100,u32(ticks.length),ticks.flatMap(u32))))));
assert.deepEqual(clock600.histogram,[[22,2],[43,2],[2,1],[7,1],[8,1],[10,1],[50,1],[63,1]]);
// Only the 48, 38 and 600 tick intervals exceed 50 ms. Exactly 30 ticks is 50 ms.
assert.deepEqual([clock600.over50,clock600.over80,clock600.maxMs],[3,1,1000]);
assert.equal(clock600.anomalies.length,1);
assert.equal(clock600.anomalies[0].duration,7158278.825);
assert.equal(clock600.mvhdSeconds,(2**32+800)/600);
assert.equal(clock600.mdhdSeconds,0);
assert.equal((await mp4Stats(new Blob([Uint8Array.of(0x1a,0x45,0xdf,0xa3)]))).message,'非 MP4，略過解析');
console.log('通過：MP4 影像軌、分段與一般時間軸、異常 duration、間隔統計與非 MP4 輸入');

const mp4 = bytes => new Blob([bytes],{type:'video/mp4;codecs=avc1'});
async function checkRepair(bytes, expected, count) {
  const original = mp4(bytes);
  const before = await mp4Stats(original);
  assert.ok(before.anomalies.length > 0);
  const {blob,repaired} = await repairMp4(original);
  assert.equal(repaired,count);
  assert.equal(blob.size,original.size);
  assert.equal(blob.type,original.type);
  // Compare every byte, including mdat, signed offsets and non-duration flags.
  assert.deepEqual(new Uint8Array(await blob.arrayBuffer()),new Uint8Array(expected));
  const after = await mp4Stats(blob);
  assert.deepEqual(after.anomalies,[]);
  assert.equal(after.samples,before.samples);
  assert.equal(after.fragments,before.fragments);
  await unchanged(blob);
}
async function unchanged(blob) {
  const result = await repairMp4(blob);
  assert.equal(result.blob,blob);
  assert.equal(result.repaired,0);
}
await checkRepair(recordingBytes(),recordingBytes(1),1);
const init = movie(full('stts',0,u32(0)));
const frag = (...runs) => box('moof',audio,box('traf',full('tfhd',0,u32(7)),...runs));
const samples = (...values) => full('trun',0x100,u32(values.length),values.flatMap(u32));
const bad = 0xffffffff;
const twice = n => file(init,frag(samples(33,n,n,33)),box('mdat',u32(bad)));
await checkRepair(twice(bad),twice(1),2);
const four = n => file(init,...[0,1,2,3].flatMap(i => [
  frag(samples(33),samples(n,22)),box('mdat',u32(bad),u32(i)),
]));
await checkRepair(four(bad),four(1),4);
const table = n => file(movie(full('stts',0,u32(3),u32(2),u32(33),u32(3),u32(n),u32(1),u32(22))));
await checkRepair(table(0x80000000),table(1),1); // One field covers three samples.
const defaultsFile = n => file(init,box('moof',box('traf',
  full('tfhd',0x3b,u32(7),u32(0),u32(bad),u32(1),u32(n),u32(bad),u32(bad)),
  full('trun',0x200,u32(2),u32(bad),u32(bad)),samples(40))));
await checkRepair(defaultsFile(bad),defaultsFile(1),1);

// Each optional field contains high bits that must survive the repair.
for (const version of [0,v1]) for (const prefix of [0,1,4,5]) {
  for (let extra=0; extra<8; extra++) {
    const flags = version | prefix | 0x100 | (extra<<9);
    const header = [1,4].filter(flag => flags&flag).flatMap(() => u32(bad));
    const tail = [1,2,4].filter(flag => extra&flag).flatMap(() => u32(bad));
    const make = n => file(init,frag(full('trun',flags,u32(3),header,
      u32(22),tail,u32(n),tail,u32(43),tail)));
    await checkRepair(make(0xfffffffe),make(1),1);
  }
}
await unchanged(mp4(file(init,frag(samples(0,1001,0x7fffffff)))));
await unchanged(new Blob());
await unchanged(mp4(Uint8Array.from({length:127},() => Math.random()*256)));
await unchanged(new Blob([recordingBytes()],{type:'video/webm'}));
// A valid patch before a later error must never escape as a partially fixed file.
for (const invalid of [
  [1,2,3], [...u32(4),...text('mdat')], [...u32(64),...text('moof')],
  frag(full('trun',0x100,u32(2),u32(bad))), frag(full('trun',0x200,u32(1))),
  box('moof',box('traf',full('tfhd',8,u32(7)))),
  movie(full('stts',0,u32(2),u32(4),u32(1))),
]) await unchanged(mp4(file(init,frag(samples(bad)),invalid)));
console.log('通過：MP4 修補只改繞回的 trun、tfhd、stts 欄位，保留其他位元組及失敗時的原檔');

// Simulate a phone-sized recording without ever allocating a 215 MB buffer.
const reads = [];
class MeasuredBlob extends Blob {
  arrayBuffer() { throw Error('Whole recording read'); }
  slice(start,end) {
    const part = super.slice(start,end);
    part.arrayBuffer = () => {
      reads.push([start,start+part.size]);
      return Blob.prototype.arrayBuffer.call(part);
    };
    return part;
  }
}
const block = new Blob([new Uint8Array(1_000_000)]);
const parts = [file(init)], payloads = [];
let cursor = parts[0].byteLength;
for (let i=0; i<60; i++) {
  const deltas = Array(i===59 ? 32 : 30).fill(33);
  if (i===19) deltas[17] = bad; // sample #588
  const moof = Uint8Array.from(frag(samples(...deltas)));
  const blocks = i<35 ? 4 : 3, length = block.size*blocks;
  const header = Uint8Array.from(i%2 ? [...u32(1),...text('mdat'),...u32(0),...u32(length+16)]
    : [...u32(length+8),...text('mdat')]);
  parts.push(moof,header,...Array(blocks).fill(block));
  cursor += moof.length+header.length;
  payloads.push([cursor,cursor+length]);
  cursor += length;
}
const large = new MeasuredBlob(parts,{type:'video/mp4'});
const repairedTake = await repairMp4(large);
assert.equal(repairedTake.repaired,1);
assert.equal(repairedTake.blob.size,large.size);
assert.ok(reads.every(([a,b]) => payloads.every(([start,end]) => b<=start || a>=end)));
const bytes = reads.reduce((sum,[a,b]) => sum+b-a,0);
assert.ok(bytes>0 && bytes<=large.size-215_000_000);
const repairedStats = await mp4Stats(repairedTake.blob);
assert.equal(repairedStats.samples,1802);
assert.deepEqual(repairedStats.anomalies,[]);
console.log('通過：60 個 fragment 修補讀取',bytes,'／',large.size,'bytes，未讀取 mdat 內容');
