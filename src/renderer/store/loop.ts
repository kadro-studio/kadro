// The seamless loop command (batch B, B2): asks for the overlap, then makes the loop (core/loop.ts) as one undo step.
import { applyLoop, loopLimits, loopProblem, parseSeconds, type LoopResult } from '../core/loop';
import type { Project } from '../core/types';
import { t } from '../i18n';
import { edit, select, toast, useEditor } from './editor';
import { askText } from './prompt';

/** Seconds with a decimal point in every language, at most two decimals, never rounded up. */
function secText(v: number): string {
  return String(Math.floor(v * 100 + 1e-6) / 100);
}

function tell(r: Exclude<LoopResult, { ok: true }>, p: Project, frames: number): void {
  const fps = p.settings.fps;
  if (r.problem === 'locked') toast(t('loop.locked', { name: r.track ?? '' }), 'error');
  else if (r.problem === 'emptyStart') toast(t('loop.emptyStart', { sec: secText(frames / fps) }), 'error');
  else toast(t('loop.tooShort', { min: secText((3 * loopLimits(p).min) / fps) }), 'error');
}

/** Asks for the overlap and makes the end of the video flow into its start. */
export async function seamlessLoop(): Promise<void> {
  const p = useEditor.getState().project;
  const fps = p.settings.fps;
  const lim = loopLimits(p);
  const early = loopProblem(p);
  if (early) {
    tell(early, p, lim.def);
    return;
  }
  const typed = await askText({
    title: t('loop.cmd'),
    message: t('loop.message', { min: secText(lim.min / fps), max: secText(lim.max / fps) }),
    value: secText(lim.def / fps),
    ok: t('loop.ok'),
    cancel: t('common.cancel'),
  });
  if (typed === null) return;
  const sec = parseSeconds(typed);
  if (!(sec > 0)) {
    toast(t('loop.badValue'), 'error');
    return;
  }
  // Outside the range the overlap is clamped; the toast names the one used.
  const frames = Math.min(lim.max, Math.max(lim.min, Math.round(sec * fps)));
  const out: { r?: LoopResult } = {};
  edit((d) => {
    out.r = applyLoop(d as Project, frames);
  });
  const r = out.r;
  if (!r) return;
  if (!r.ok) {
    tell(r, useEditor.getState().project, frames);
    return;
  }
  select([]);
  toast(t('loop.done', { sec: secText(r.overlap), len: secText(r.length) }), 'success');
}
