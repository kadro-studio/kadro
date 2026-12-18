// Motion blur. A frame is drawn as the mean of several samples taken across the
// shutter: in each, the clips with motion blur stand where their keyframes,
// animations, transitions and the effects that move the picture put them at that
// instant (see resolveScene's `phase`). A transition moves both of its clips when
// either has motion blur. The number of samples follows how far things move
// within the frame, and a frame where nothing moves is drawn once, as ever.
import { contentSize } from '../core/geometry';
import { inBox, type Mask } from '../core/modifiers';
import { effectBeat } from '../core/rhythm';
import { frameLocal, resolveScene, shutterOf, type LayerPlan } from '../core/scene';
import type { Clip, MediaAsset, Project } from '../core/types';
import { getFx, paramValues } from './fx/registry';
import { movesPicture, usesBeat } from './fx/types';
import { hasBackgroundFill } from './items';

const blurred = new WeakMap<Project, boolean>();

/** True when some clip of the project has motion blur on (checked once per project state). */
export function hasMotionBlur(p: Project): boolean {
  let v = blurred.get(p);
  if (v === undefined) {
    v = p.tracks.some((tr) => tr.clips.some((c) => shutterOf(c) > 0));
    blurred.set(p, v);
  }
  return v;
}

const timed = new Map<string, boolean>();

/** Samples for a layer whose effects move the picture by themselves (how far cannot be told from outside the shader). */
const FX_SAMPLES = 8;

/**
 * True when the clip has an effect that moves the picture (FxDef.moves, with its
 * parameter values) and is moving it right now: one driven by time, or by a beat that
 * hit less than 1.5 s before the frame's own moment `time` (timeline seconds; `outFps`
 * as in beatState). Other effects are drawn at the frame's moment in every sample and
 * need no samples.
 */
function effectsMoving(p: Project, clip: Clip, time: number, outFps: number): boolean {
  for (const e of clip.effects) {
    if (!e.enabled) continue;
    const def = getFx(e.type);
    if (!def || !movesPicture(def, paramValues(def, e.params))) continue;
    if (usesBeat(def)) {
      const b = effectBeat(p, e.beat, time, outFps);
      if (b.on && b.since < 1.5) return true;
    }
    let byTime = timed.get(def.glsl);
    if (byTime === undefined) {
      byTime = /\bu_time\b/.test(def.glsl);
      if (timed.size > 400) timed.clear();
      timed.set(def.glsl, byTime);
    }
    if (byTime) return true;
  }
  return false;
}

/** How far (project px) a layer travels between two samples of the same frame. */
function travel(p: Project, a: LayerPlan, b: LayerPlan, media: Map<string, MediaAsset>): number {
  const { width: W, height: H } = p.settings;
  const size = a.clip.type === 'text' ? { w: W * 0.6, h: H * 0.3 } : contentSize(a.clip, a.clip.mediaId ? media.get(a.clip.mediaId) : undefined, W, H);
  const reach = 0.5 * Math.hypot(size.w, size.h);
  let d = Math.hypot(b.x - a.x, b.y - a.y);
  d += Math.abs(b.scale - a.scale) * reach;
  d += Math.abs(((b.rotation - a.rotation) * Math.PI) / 180) * reach * Math.max(Math.abs(a.scale), Math.abs(b.scale));
  d += Math.abs(b.blur - a.blur) * 0.0003 * W;
  // Wipes and shader transitions move an edge across the frame, and so does the wipe or iris
  // animation of a clip over a background fill (drawn in frame space, see buildItems).
  const fill = hasBackgroundFill(a.clip);
  const frameMask = (l: LayerPlan): Mask | null => l.mask ?? (fill && l.boxMask ? inBox(l.boxMask, W / H) : null);
  const fa = frameMask(a);
  const fb = frameMask(b);
  if (fa && fb && fa.kind === fb.kind) {
    d += Math.abs(fb.offset - fa.offset) * Math.hypot(W, H) + Math.abs(fb.radius - fa.radius) * H + Math.abs(fb.progress - fa.progress) * Math.PI * H;
  }
  // An in/out animation's wipe or iris moves an edge across the layer's own box, at the layer's scale:
  // a wipe against its diagonal, an iris against its half-diagonal.
  const ma = fill ? null : a.boxMask;
  const mb = fill ? null : b.boxMask;
  if (ma && mb && ma.kind === mb.kind) d += (2 * Math.abs(mb.offset - ma.offset) + Math.abs(mb.progress - ma.progress)) * reach * Math.max(Math.abs(a.scale), Math.abs(b.scale));
  if (a.group && b.group) d += Math.abs(b.group.progress - a.group.progress) * W;
  return d;
}

/**
 * The samples a frame at time t needs: `central` alone when nothing blurred
 * moves, otherwise up to `maxSamples` scenes spread across the shutter.
 * `scale` is output pixels per project pixel; `outFps` the rate of the frames
 * being drawn when it is not the project's (an export's, see resolveScene).
 */
export function motionSamples(p: Project, t: number, media: Map<string, MediaAsset>, central: LayerPlan[], scale: number, maxSamples: number, outFps = 0): LayerPlan[][] {
  if (!hasMotionBlur(p) || !central.some((l) => shutterOf(l.clip) > 0)) return [central];
  const a = resolveScene(p, t, media, -0.5, outFps);
  const b = resolveScene(p, t, media, 0.5, outFps);
  const key = (l: LayerPlan) => `${l.clip.id}|${l.tail ? 1 : 0}`;
  const ends = new Map(b.map((l) => [key(l), l]));
  let far = 0;
  let need = 1;
  for (const l of a) {
    const other = ends.get(key(l));
    if (!other) {
      // The layer fades in or out within the frame.
      need = Math.max(need, 4);
      continue;
    }
    // A layer without blur of its own stands still across the shutter, unless the other clip of its transition blurs it.
    far = Math.max(far, travel(p, l, other, media));
    // Judged at the frame's own moment, like the hits themselves; a sharp layer keeps the frame's effect time.
    if (shutterOf(l.clip) && effectsMoving(p, l.clip, l.clip.start + frameLocal(l), l.outFps ?? 0)) need = Math.max(need, FX_SAMPLES);
  }
  // A layer that appears within the frame (drawn at the frame's own moment, not yet at the shutter's
  // start: the incoming clip of a transition whose progress runs across its partner's wider shutter)
  // needs samples too, as one that leaves does; how far it moves is measured from the frame's moment
  // on. One not drawn at the frame's moment yet (the first frame of a transition) is left to the next
  // frame, so a cut stays a cut.
  const starts = new Set(a.map(key));
  const mids = new Map(central.map((l) => [key(l), l]));
  for (const l of b) {
    const mid = starts.has(key(l)) ? undefined : mids.get(key(l));
    if (!mid) continue;
    need = Math.max(need, 4);
    far = Math.max(far, 2 * travel(p, mid, l, media));
  }
  const px = far * scale;
  if (px >= 0.6) need = Math.max(need, Math.max(3, Math.ceil(px / 2)));
  const n = Math.min(maxSamples, need);
  if (n <= 1) return [central];
  const out: LayerPlan[][] = [];
  for (let j = 0; j < n; j++) out.push(resolveScene(p, t, media, (j + 0.5) / n - 0.5, outFps));
  return out;
}
