import type { AnimProp, Clip, Ease, Keyframe } from './types';

export const ANIM_PROPS: AnimProp[] = ['x', 'y', 'scale', 'rotation', 'opacity', 'volume'];

/** Static (non-animated) value of a property. */
function baseValue(clip: Clip, prop: AnimProp): number {
  return prop === 'volume' ? clip.volume : clip.transform[prop];
}

function setBase(clip: Clip, prop: AnimProp, v: number): void {
  if (prop === 'volume') clip.volume = v;
  else clip.transform[prop] = v;
}

/** Volume keyframes are linear so ffmpeg can reproduce them exactly on export. */
function newEase(prop: AnimProp): Ease {
  return prop === 'volume' ? 'linear' : 'easeInOut';
}

export function applyEase(ease: Ease, p: number): number {
  switch (ease) {
    case 'hold':
      return 0;
    case 'easeIn':
      return p * p * p;
    case 'easeOut':
      return 1 - Math.pow(1 - p, 3);
    case 'easeInOut':
      return p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
    default:
      return p;
  }
}

export function evalKeyframes(kfs: Keyframe[], t: number): number {
  if (t <= kfs[0].t) return kfs[0].v;
  const last = kfs[kfs.length - 1];
  if (t >= last.t) return last.v;
  for (let i = 0; i < kfs.length - 1; i++) {
    const a = kfs[i];
    const b = kfs[i + 1];
    if (t >= a.t && t <= b.t) {
      const span = b.t - a.t;
      const p = span > 0 ? (t - a.t) / span : 1;
      return a.v + (b.v - a.v) * applyEase(a.ease, p);
    }
  }
  return last.v;
}

/** Value of an animatable transform property at clip-local time. */
export function propValue(clip: Clip, prop: AnimProp, localT: number): number {
  const kfs = clip.keyframes[prop];
  if (kfs && kfs.length > 0) return evalKeyframes(kfs, localT);
  return baseValue(clip, prop);
}

/**
 * Where a motion-blur sample at `at` reads keyframes when its frame stands at
 * `frame` (clip-local seconds). A 'hold' key whose next key has another value
 * jumps just after that next key's time, or at that time itself when the next
 * key is the last one (evalKeyframes gives the last value from its time on); a
 * sample stays on the frame's side of every such jump, so a jump behaves like a
 * cut. Anything else reads at `at`.
 */
export function holdSide(kfs: Keyframe[], frame: number, at: number): number {
  if (at > frame) {
    for (let i = 0; i + 1 < kfs.length; i++) {
      if (kfs[i].ease !== 'hold' || kfs[i + 1].v === kfs[i].v) continue;
      const j = kfs[i + 1].t;
      if (j >= frame && j < at) return Math.max(frame, j - 1e-6);
    }
  } else if (at < frame) {
    for (let i = kfs.length - 2; i >= 0; i--) {
      if (kfs[i].ease !== 'hold' || kfs[i + 1].v === kfs[i].v) continue;
      const j = kfs[i + 1].t;
      // A frame standing exactly on the last key has made the jump into it.
      if (j >= at && (j < frame || (j === frame && i + 2 === kfs.length))) return Math.min(frame, j + 1e-6);
    }
  }
  return at;
}

/**
 * A property for the motion-blur sample at clip-local `at` of the frame at
 * `frame`: as propValue, but never across a 'hold' jump the frame has not made
 * (see holdSide). With at === frame it is simply propValue.
 */
export function sampleProp(clip: Clip, prop: AnimProp, frame: number, at: number): number {
  const kfs = clip.keyframes[prop];
  if (at === frame || !kfs || kfs.length < 2) return propValue(clip, prop, at);
  return evalKeyframes(kfs, holdSide(kfs, frame, at));
}

export function isAnimated(clip: Clip, prop: AnimProp): boolean {
  return (clip.keyframes[prop]?.length ?? 0) > 0;
}

export function keyframeAt(clip: Clip, prop: AnimProp, localT: number, tol: number): Keyframe | null {
  return clip.keyframes[prop]?.find((k) => Math.abs(k.t - localT) <= tol) ?? null;
}

/**
 * Sets a property at a clip-local time. Animated properties get a keyframe
 * inserted/updated; static ones simply change. Mutates (use inside immer).
 */
export function setPropAt(clip: Clip, prop: AnimProp, localT: number, value: number, tol: number): void {
  const kfs = clip.keyframes[prop];
  if (!kfs || kfs.length === 0) {
    setBase(clip, prop, value);
    return;
  }
  const existing = kfs.find((k) => Math.abs(k.t - localT) <= tol);
  if (existing) existing.v = value;
  else {
    kfs.push({ t: localT, v: value, ease: newEase(prop) });
    kfs.sort((a, b) => a.t - b.t);
  }
}

/** Adds a keyframe with the current value, or removes the one at this time. Mutates. */
export function toggleKeyframe(clip: Clip, prop: AnimProp, localT: number, tol: number): void {
  const current = propValue(clip, prop, localT);
  const kfs = clip.keyframes[prop] ?? [];
  const idx = kfs.findIndex((k) => Math.abs(k.t - localT) <= tol);
  if (idx >= 0) {
    kfs.splice(idx, 1);
    if (kfs.length === 0) {
      delete clip.keyframes[prop];
      setBase(clip, prop, current);
      return;
    }
  } else {
    kfs.push({ t: localT, v: current, ease: newEase(prop) });
    kfs.sort((a, b) => a.t - b.t);
  }
  clip.keyframes[prop] = kfs;
}

export function clearKeyframes(clip: Clip, prop: AnimProp, localT: number): void {
  const v = propValue(clip, prop, localT);
  delete clip.keyframes[prop];
  setBase(clip, prop, v);
}

/** Shifts all keyframes by dt (used when the clip's start is trimmed). Mutates. */
export function shiftKeyframes(clip: Clip, dt: number): void {
  for (const prop of ANIM_PROPS) {
    const kfs = clip.keyframes[prop];
    if (kfs) for (const k of kfs) k.t += dt;
  }
}

/** All keyframe times of a clip (deduplicated, sorted). */
export function keyframeTimes(clip: Clip): number[] {
  const set = new Set<number>();
  for (const prop of ANIM_PROPS) for (const k of clip.keyframes[prop] ?? []) set.add(Math.round(k.t * 1000) / 1000);
  return [...set].sort((a, b) => a - b);
}
