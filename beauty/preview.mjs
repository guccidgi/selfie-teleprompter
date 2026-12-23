import { createPipeline } from './pipeline.mjs';
import { createDiagnostics } from './diagnostics.mjs';
import { restrictFetch } from './detector.mjs';

// Module initialization runs once, even across multiple takes.
restrictFetch();

export function createPreview({ video, settings, onFrame, ...options }) {
  const diagnostics = createDiagnostics(video, settings);
  let missingSince;
  const pipeline = createPipeline({
    ...options, video, settings, diagnostics,
    onFrame(start, end, face, enabled) {
      if (!pipeline.model) return;
      if (!enabled || face) missingSince = undefined;
      else missingSince ??= start;
      onFrame(start, end, face, missingSince);
    },
  });
  return { pipeline, diagnostics };
}

export const diagnosticText = fields => Object.entries(fields).map(([k,v]) =>
  k + ': ' + (Array.isArray(v) ? JSON.stringify(v) : v)).join('\n');

export function bindCompare(button, change) {
  button.onpointerdown = event => {
    if (!event.isPrimary) return;
    button.setPointerCapture(event.pointerId);
    change(true);
  };
  button.onpointerup = button.onpointercancel = button.onlostpointercapture = button.onblur = () => change(false);
  button.oncontextmenu = event => event.preventDefault();
  button.onkeydown = e => { if (e.key === ' ' || e.key === 'Enter') change(true); };
  button.onkeyup = () => change(false);
}
