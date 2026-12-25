export { repairMp4 } from './mp4repair.mjs';

// Plain booleans are preferences. Some browsers still reject audio constraints.
const audio = { echoCancellation:false, noiseSuppression:false, autoGainControl:false };
const audioFields = [...Object.keys(audio), 'sampleRate', 'channelCount'];

export async function openCameraStream() {
  const video = { facingMode:'user', width:{ ideal:1920 }, height:{ ideal:1080 }, frameRate:{ ideal:30 } };
  let stream, fallback;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video, audio });
  } catch (error) {
    if (error?.name !== 'OverconstrainedError' && error?.name !== 'TypeError') throw error;
    fallback = '麥克風 '+error.name+'，改用 audio: true';
    stream = await navigator.mediaDevices.getUserMedia({ video, audio:true });
  }

  // Keep only reported audio properties. Never copy device or group identifiers.
  let actual;
  try { actual = stream.getAudioTracks()[0]?.getSettings?.(); }
  catch { /* An unavailable diagnostic must not interrupt recording. */ }
  const microphone = Object.fromEntries(audioFields.map(key => [key, actual?.[key] ?? '未提供']));
  return { stream, microphone, fallback };
}

const candidates = [
  'video/mp4;codecs=avc1,mp4a', 'video/mp4;codecs=hvc1,mp4a', 'video/mp4',
  'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm',
];
export function recordingOptions() {
  const mimeType = candidates.find(type => MediaRecorder.isTypeSupported?.(type));
  const options = { videoBitsPerSecond:16000000, audioBitsPerSecond:192000 };
  if (mimeType) options.mimeType = mimeType;
  return options;
}
