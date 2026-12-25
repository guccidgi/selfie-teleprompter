import { mp4Stats } from './mp4stats.mjs';
import { version } from './diagnostics.mjs';
import { recordingOptions, repairMp4 } from '../media.mjs';

// An empty argument list differs from a frame rate of zero (manual delivery).
const shortVariants = [
  ['A',[30],[1000]], ['B',[30],[]],
  ['C',[],[1000]],   ['D',[],[]],
  ['E',[60],[]],     ['F',[0],[]],
  ['G',null,[1000]],
];
const longVariants = [['L1',[],[1000]], ['L2',[],[]]];

async function take(run, rate, slice, label) {
  const {canvas, source, diagnostics:d, seconds, controller:{signal}} = run;
  const result = {draws:0, callbacks:0, elapsed:0, error:'無'};
  const chunks = [];
  let track, recorder, timer, timeout, countdown, cancel, start;
  // Freeze both counters when stop is requested, before the encoder drains.
  function snapshot() {
    clearInterval(countdown);
    run.onDraw = null;
    if (!start) return;
    result.elapsed = (performance.now()-start.time)/1000;
    result.draws = d.frames-start.frames;
    result.callbacks = d.callbacks-start.callbacks;
    start = null;
  }
  try {
    track = rate ? canvas.captureStream(...rate).getVideoTracks()[0] : source.getVideoTracks()[0].clone();
    if (rate?.[0] === 0 && typeof track.requestFrame !== 'function') {
      result.message = '不支援 requestFrame，略過';
      return result;
    }
    // Only the new video track belongs to this take. Borrow the live microphone.
    const stream = new MediaStream([track,...source.getAudioTracks()]);
    const options = recordingOptions();
    recorder = new MediaRecorder(stream,options);
    await new Promise((resolve,reject) => {
      cancel = resolve;
      signal.addEventListener('abort',cancel,{once:true});
      recorder.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
      recorder.onerror = () => {
        result.error = '有';
        snapshot();
        // A final dataavailable and stop can still follow an error.
      };
      recorder.onstop = resolve;
      recorder.start(...slice);
      start = {time:performance.now(), frames:d.frames, callbacks:d.callbacks};
      if (run.long) {
        let last;
        const tick = () => {
          const left = Math.ceil(seconds-(performance.now()-start.time)/1000);
          if (left > 0 && left !== last) run.progress(label+' · 剩下 '+left+' 秒');
          last = left;
        };
        tick();
        countdown = setInterval(tick,250);
      }
      if (rate?.[0] === 0) {
        run.onDraw = () => {
          try { track.requestFrame(); }
          catch {
            result.message = '不支援 requestFrame，略過';
            resolve();
          }
        };
      }
      timer = setTimeout(() => {
        snapshot();
        if (run.long) run.progress(label+' · 分析中');
        try { if (recorder.state !== 'inactive') recorder.stop(); }
        catch (error) { reject(error); }
      },seconds*1000);
      timeout = setTimeout(() => {
        result.error = '等待停止逾時';
        resolve();
      },seconds*1000+5000);
    });
    if (!signal.aborted && !result.message) {
      const type = chunks[0]?.type || recorder.mimeType || options.mimeType;
      result.blob = new Blob(chunks,{type});
    }
  } catch {
    if (!track) result.message = '不支援這種影像擷取方式';
    else result.error = '有（建立、啟動或停止失敗）';
  } finally {
    snapshot();
    clearTimeout(timer);
    clearTimeout(timeout);
    if (cancel) signal.removeEventListener('abort',cancel);
    if (recorder) {
      recorder.onstop = recorder.onerror = recorder.ondataavailable = null;
      try { if (recorder.state !== 'inactive') recorder.stop(); } catch { /* Already stopped. */ }
    }
    track?.stop();
  }
  return result;
}

const fixed = n => Number.isFinite(n) ? n.toFixed(3) : '未提供';
function timing(stats, elapsed, windowSeconds) {
  if (stats.message) return stats.message;
  const {samples,timeline,endSeconds,fps,histogram,anomalies} = stats;
  const invalid = anomalies.map(a => '#'+a.sample+' @ '+fixed(a.at)+'s ('+fixed(a.duration)+'s)');
  const lines = [
    '影像 sample 數: '+samples+' · fragment 數: '+stats.fragments,
    '解碼時間軸 (秒): '+fixed(timeline[0])+' → '+fixed(endSeconds),
    '平均 fps（時間軸）: '+fixed(fps)+' · 平均 fps（實錄）: '+fixed(samples/elapsed),
    'mvhd (秒): '+fixed(stats.mvhdSeconds)+' · mdhd (秒): '+fixed(stats.mdhdSeconds),
    '相鄰間隔直方圖（前 8）: '+(histogram.map(([ms,n]) => ms+'ms × '+n).join('、') || '無'),
    '> 50ms: '+stats.over50+' · > 80ms: '+stats.over80+' · 最大: '+fixed(stats.maxMs)+'ms',
    '異常 duration 數: '+anomalies.length+(invalid.length ? '\n'+invalid.join('、') : ''),
  ];
  if (windowSeconds) {
    const bins = stats.samplesPer10s.map((count,i) =>
      i*10+'–'+Math.min((i+1)*10,windowSeconds)+' 秒 '+count);
    lines.push('每 10 秒一段的 sample 數: '+bins.join('、')+' · 區間外: '+stats.outsideWindow);
  }
  return lines.join('\n');
}

async function section(run, [name,rate,slice], label) {
  const {draws,callbacks,elapsed,error,blob,message} = await take(run,rate,slice,label);
  const windowSeconds = run.long ? run.seconds : 0;
  const path = rate ? 'captureStream('+rate+')'+(name==='F' ? ' + requestFrame()' : '') : '相機原始串流';
  const lines = [
    name+'. '+path+' + start('+slice+')',
    '實錄秒數: '+fixed(elapsed)+' · draw 次數: '+draws+' · rVFC 回呼數: '+callbacks,
    'Blob 大小 (bytes): '+(blob?.size || 0)+' · Blob type: '+(blob?.type || '無'),
    'recorder error: '+error,
    message || (blob?.size ? timing(await mp4Stats(blob,{windowSeconds}),elapsed,windowSeconds) : '沒有錄到影片'),
  ];
  if (run.long && blob?.size && !message) {
    const result = await repairMp4(blob);
    const after = await mp4Stats(result.blob,{windowSeconds});
    lines.push('修補後異常 duration 數: '+(after.anomalies?.length ?? '未提供')+'（修補 '+result.repaired+' 筆）');
  }
  return lines.join('\n');
}

export async function runTrials(run) {
  const {signal} = run.controller;
  const variants = run.long ? longVariants : shortVariants;
  const labelFor = i => (i+1)+'/'+variants.length+' '+variants[i][0];
  const audio = Object.entries(run.diagnostics.microphone).map(([key,value]) => key+': '+value);
  const report = [[version, navigator.userAgent, ...audio].join(' · ')];
  // Keep first-use inference and shader compilation out of the first take.
  run.progress(labelFor(0)+' · 美膚準備中');
  const d = run.diagnostics, before = d.found+d.empty;
  await new Promise(resolve => {
    const finish = () => {
      clearTimeout(timeout);
      signal.removeEventListener('abort',finish);
      run.onDraw = null;
      resolve();
    };
    const timeout = setTimeout(finish,4000);
    signal.addEventListener('abort',finish,{once:true});
    run.onDraw = () => { if (d.found+d.empty > before) finish(); };
  });
  if (signal.aborted) return;
  for (const [i,variant] of variants.entries()) {
    const label = labelFor(i);
    run.progress(label+' · 錄影中');
    report.push(await section(run,variant,label));
    if (signal.aborted) return;
    if (i+1 === variants.length) break;
    for (let left=run.long ? 2 : 1; left>0; left--) {
      run.progress(label+(run.long ? ' · 休息 '+left+' 秒' : ' · 休息中'));
      await new Promise(resolve => setTimeout(resolve,1000));
      if (signal.aborted) return;
    }
  }
  return report.join('\n\n');
}
