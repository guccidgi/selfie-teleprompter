// Minimal ISO boxes, with no media payload. Times in the video track are ms.
const u32 = n => [n>>>24, n>>>16&255, n>>>8&255, n&255];
const text = s => [...s].map(c => c.charCodeAt(0));
const box = (type,...parts) => {
  const payload = parts.flat();
  return [...u32(payload.length+8),...text(type),...payload];
};
const full = (type,flags,...parts) => box(type,u32(flags),...parts);
const v1 = 1<<24;
const file = (...boxes) => Uint8Array.from([box('ftyp',text('isom'),u32(0)),...boxes].flat()).buffer;
const movie = stts => box('moov',
  full('mvhd',0,u32(0),u32(0),u32(600),u32(6000)),
  box('trak',full('tkhd',0,u32(0),u32(0),u32(1)),
    box('mdia',full('hdlr',0,u32(0),text('soun')))),
  box('trak',full('tkhd',v1,new Array(16).fill(0),u32(7)),
    box('mdia',full('hdlr',0,u32(0),text('vide')),
      full('mdhd',v1,new Array(16).fill(0),u32(1000),u32(1),u32(704)),
      box('minf',box('stbl',stts)))),
  box('mvex',full('trex',0,u32(7),u32(1),u32(40))));

export { u32, text, box, full, v1, file, movie };

// Put a second 0xffffffff in mdat as a guard against scanning the payload.
export function recordingBytes(delta = 0xffffffff) {
  const part = n => box('moof',box('traf',full('tfhd',0,u32(7)),
    full('trun',0x100,u32(2),u32(33),u32(n))));
  const payload = box('mdat',u32(0xffffffff),u32(0x80000000));
  return new Uint8Array(file(movie(full('stts',0,u32(0))),part(delta),payload,part(33),payload));
}

// Keep the browser recorder and its stop event, replacing only the encoded bytes.
export async function simulateRecording(page) {
  await page.evaluate(bytes => {
    window.MediaRecorder = class extends MediaRecorder {
      constructor(...args) {
        super(...args);
        this.addEventListener('dataavailable',event => event.stopImmediatePropagation());
        this.addEventListener('stop',() => {
          const data = new Blob([bytes],{type:'video/mp4'});
          this.ondataavailable({data});
        });
      }
    };
    navigator.canShare = () => true;
    navigator.share = async ({files}) => { window.sharedFile = files[0]; };
  },recordingBytes());
}
