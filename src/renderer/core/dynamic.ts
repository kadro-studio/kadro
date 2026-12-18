// Dynamic editing: speed ramps, camera moves, effects on the beat and zoom cuts.
// Pure functions that work out curves or keyframes; the store applies them as
// one undo step.
import { cutCurve } from './speed';
import { clamp } from './time';
import type { AnimProp, Keyframe, SpeedPoint } from './types';

// ---------------------------------------------------------------------------
// Speed ramps (CapCut's "curve speed"): shapes for a clip's speed curve.

export const RAMP_PRESETS = ['montage', 'hero', 'bullet', 'jumpCut', 'flashIn', 'flashOut', 'slowDown', 'speedUp'] as const;
export type RampPreset = (typeof RAMP_PRESETS)[number];

/** Speed at points spread evenly over the resulting piece of timeline. */
const RAMPS: Record<RampPreset, number[]> = {
  montage: [1.8, 2.6, 0.6, 0.45, 2.4, 2.8, 0.6, 0.5, 1.8],
  hero: [1, 1, 1.2, 0.3, 0.2, 0.3, 1.2, 1, 1],
  bullet: [3, 3, 2.2, 0.3, 0.15, 0.3, 2.2, 3, 3],
  jumpCut: [1, 1, 1.2, 4.5, 6, 4.5, 1.2, 1, 1],
  flashIn: [6, 5, 3, 1.6, 1, 1, 1, 1, 1],
  flashOut: [1, 1, 1, 1, 1, 1.6, 3, 5, 6],
  slowDown: [1.6, 1.3, 1, 0.75, 0.55, 0.42, 0.33, 0.3, 0.3],
  speedUp: [0.5, 0.6, 0.8, 1.1, 1.5, 2, 2.6, 3.2, 3.6],
};

/** Speed of a ramp at v (0..1 through it); `strength` scales how far it strays from 1×. */
export function rampSpeedAt(preset: RampPreset, v: number, strength = 1): number {
  const pts = RAMPS[preset];
  const x = clamp(v, 0, 1) * (pts.length - 1);
  const i = Math.min(pts.length - 2, Math.floor(x));
  const f = x - i;
  // Interpolated in log space: halving and doubling are equally far from 1×.
  const l = Math.log(pts[i]) * (1 - f) + Math.log(pts[i + 1]) * f;
  return clamp(Math.exp(l * strength), 0.1, 16);
}

/** A ramp as speed-curve points: the speeds themselves (1 = normal), spread evenly along the clip. */
export function rampPoints(preset: RampPreset, strength = 1): SpeedPoint[] {
  const pts = RAMPS[preset];
  return pts.map((v, i) => ({ x: i / (pts.length - 1), v: clamp(Math.exp(Math.log(v) * strength), 0.1, 16) }));
}

// ---------------------------------------------------------------------------
// Velocity on the beat: a speed curve whose bursts land on the music's beats.

export const VELOCITY_STYLES = ['hit', 'burst', 'rampUp'] as const;
export type VelocityStyle = (typeof VELOCITY_STYLES)[number];

/** One beat-to-beat stretch of a velocity shape: points as [part of the stretch 0..1, speed], fast = 1, slow = 0. */
const VELOCITY_SHAPES: Record<VelocityStyle, [number, number][]> = {
  // Fast on the beat, slow in between: the classic.
  hit: [
    [0, 1],
    [0.28, 0],
    [0.72, 0],
    [1, 1],
  ],
  // A jump to fast right on the beat that eases down to slow.
  burst: [
    [0, 1],
    [0.45, 0],
    [1, 0],
  ],
  // Slow after the beat, accelerating into the next one.
  rampUp: [
    [0, 0],
    [0.5, 0],
    [1, 1],
  ],
};

/** The shape of one stretch, for the small pictures of the styles. */
export function velocityShape(style: VelocityStyle): [number, number][] {
  return VELOCITY_SHAPES[style];
}

/**
 * A speed curve (relative, mean 1) for a clip `duration` seconds long whose
 * bursts land on `beats` (clip-local seconds; beats just outside the clip help
 * shape its edges). `ratio` is the fastest speed over the slowest. Returns
 * undefined when no beat falls inside the clip.
 */
export function velocityCurve(style: VelocityStyle, beats: number[], duration: number, ratio: number): SpeedPoint[] | undefined {
  const inside = beats.filter((b) => b > 1e-3 && b < duration - 1e-3);
  if (inside.length === 0 || !(duration > 0)) return undefined;
  const sorted = [...beats].sort((a, b) => a - b);
  // A beat before the clip and one after it, so the first and last stretches have both ends.
  const gap = sorted.length > 1 ? (sorted[sorted.length - 1] - sorted[0]) / (sorted.length - 1) : Math.max(0.2, duration / 2);
  while (sorted[0] > 0) sorted.unshift(sorted[0] - gap);
  while (sorted[sorted.length - 1] < duration) sorted.push(sorted[sorted.length - 1] + gap);
  const fast = Math.sqrt(Math.max(1, ratio));
  const slow = 1 / fast;
  const shape = VELOCITY_SHAPES[style];
  const pts: SpeedPoint[] = [];
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i];
    const len = sorted[i + 1] - a;
    for (const [u, f] of shape) pts.push({ x: (a + u * len) / duration, v: f ? fast : slow });
  }
  return cutCurve(pts, 0, 1).points;
}

// ---------------------------------------------------------------------------
// Camera moves over a whole clip, as keyframes on its transform.

export const CAMERA_MOVES = ['zoomIn', 'zoomOut', 'panLeft', 'panRight', 'panUp', 'panDown', 'handheld', 'pulse', 'tilt'] as const;
export type CameraMove = (typeof CAMERA_MOVES)[number];

export interface TransformBase {
  x: number;
  y: number;
  scale: number;
  rotation: number;
}

export interface MotionResult {
  keyframes: Partial<Record<AnimProp, Keyframe[]>>;
  /** Static values set alongside (e.g. a little zoom so a pan never shows the edge). */
  statics: Partial<TransformBase>;
}

/** Repeatable pseudo-random numbers in -1..1 (the same clip always shakes the same way). */
function wobble(seed: number): number {
  const s = Math.sin(seed * 12.9898 + 78.233) * 43758.5453;
  return (s - Math.floor(s)) * 2 - 1;
}

export function cameraMove(move: CameraMove, duration: number, base: TransformBase, frame: { w: number; h: number }, strength = 1): MotionResult {
  const d = Math.max(0.05, duration);
  const k = clamp(strength, 0.2, 3);
  const line = (v0: number, v1: number): Keyframe[] => [
    { t: 0, v: v0, ease: 'easeInOut' },
    { t: d, v: v1, ease: 'linear' },
  ];
  // A pan needs the picture a bit larger than the frame so its edges stay out of view.
  const zoom = 1 + 0.16 * k;
  const panX = ((zoom - 1) / 2) * frame.w * 0.9;
  const panY = ((zoom - 1) / 2) * frame.h * 0.9;
  switch (move) {
    case 'zoomIn':
      return { keyframes: { scale: line(base.scale, base.scale * (1 + 0.22 * k)) }, statics: {} };
    case 'zoomOut':
      return { keyframes: { scale: line(base.scale * (1 + 0.22 * k), base.scale) }, statics: {} };
    case 'panLeft':
      return { keyframes: { x: line(base.x + panX, base.x - panX) }, statics: { scale: base.scale * zoom } };
    case 'panRight':
      return { keyframes: { x: line(base.x - panX, base.x + panX) }, statics: { scale: base.scale * zoom } };
    case 'panUp':
      return { keyframes: { y: line(base.y + panY, base.y - panY) }, statics: { scale: base.scale * zoom } };
    case 'panDown':
      return { keyframes: { y: line(base.y - panY, base.y + panY) }, statics: { scale: base.scale * zoom } };
    case 'handheld': {
      // A slow, slightly uneven drift, like a camera held in hand.
      const step = 0.45;
      const xs: Keyframe[] = [];
      const ys: Keyframe[] = [];
      const rs: Keyframe[] = [];
      const ax = frame.w * 0.006 * k;
      const ay = frame.h * 0.006 * k;
      const n = Math.max(1, Math.ceil(d / step));
      for (let i = 0; i <= n; i++) {
        const t = Math.min(d, i * step);
        xs.push({ t, v: base.x + wobble(i + 1) * ax, ease: 'easeInOut' });
        ys.push({ t, v: base.y + wobble(i + 101) * ay, ease: 'easeInOut' });
        rs.push({ t, v: base.rotation + wobble(i + 201) * 0.5 * k, ease: 'easeInOut' });
      }
      return { keyframes: { x: xs, y: ys, rotation: rs }, statics: { scale: base.scale * (1 + 0.04 * k) } };
    }
    case 'pulse': {
      // Breathing zoom, about two beats a second.
      const ks: Keyframe[] = [];
      const half = 0.25;
      for (let i = 0; i * half <= d + 1e-6; i++) ks.push({ t: Math.min(d, i * half), v: base.scale * (i % 2 ? 1 + 0.05 * k : 1), ease: 'easeInOut' });
      return { keyframes: { scale: ks }, statics: {} };
    }
    case 'tilt':
      return {
        keyframes: { rotation: line(base.rotation - 2 * k, base.rotation + 2 * k) },
        statics: { scale: base.scale * (1 + 0.1 * k) },
      };
  }
}

// ---------------------------------------------------------------------------
// Effects on the beat: a short move at every beat, as keyframes.

export const BEAT_FX = ['punch', 'shake', 'swing', 'blink'] as const;
export type BeatFx = (typeof BEAT_FX)[number];

/**
 * Keyframes for an effect at each beat (clip-local seconds, sorted). Between
 * beats the property rests at its base value; each hit snaps in on the beat.
 */
export function beatKeyframes(fx: BeatFx, beats: number[], duration: number, base: TransformBase & { opacity: number }, frame: { w: number; h: number }, strength = 1): Partial<Record<AnimProp, Keyframe[]>> {
  const k = clamp(strength, 0.2, 3);
  const hits = beats.filter((b) => b >= 0 && b < duration - 0.02);
  const out: Partial<Record<AnimProp, Keyframe[]>> = {};
  const track = (prop: AnimProp, rest: number, shape: (i: number) => { dt: number; v: number }[]) => {
    const ks: Keyframe[] = [{ t: 0, v: rest, ease: 'hold' }];
    hits.forEach((b, i) => {
      const room = Math.min((hits[i + 1] ?? duration) - b, duration - b);
      const pts = shape(i);
      const span = pts[pts.length - 1].dt;
      const fit = Math.min(1, (room * 0.85) / span);
      // Hold the rest value up to the beat, then the hit.
      if (b > ks[ks.length - 1].t + 1e-4) ks.push({ t: b, v: rest, ease: 'hold' });
      else ks[ks.length - 1] = { t: ks[ks.length - 1].t, v: rest, ease: 'hold' };
      pts.forEach((pt, j) => ks.push({ t: b + 1e-3 + pt.dt * fit, v: pt.v, ease: j === pts.length - 1 ? 'hold' : 'easeOut' }));
    });
    out[prop] = ks;
  };
  switch (fx) {
    case 'punch': {
      const peak = base.scale * (1 + 0.12 * k);
      track('scale', base.scale, () => [
        { dt: 0, v: peak },
        { dt: 0.28, v: base.scale },
      ]);
      break;
    }
    case 'shake': {
      const ax = frame.w * 0.018 * k;
      const ay = frame.h * 0.012 * k;
      const shape = (a: number, phase: number) => () => [
        { dt: 0, v: a * phase },
        { dt: 0.04, v: -a * phase * 0.8 },
        { dt: 0.08, v: a * phase * 0.5 },
        { dt: 0.12, v: -a * phase * 0.25 },
        { dt: 0.17, v: 0 },
      ];
      const off = (rest: number, shapeFn: () => { dt: number; v: number }[]) => () => shapeFn().map((p) => ({ dt: p.dt, v: rest + p.v }));
      track('x', base.x, off(base.x, shape(ax, 1)));
      track('y', base.y, off(base.y, shape(ay, -1)));
      break;
    }
    case 'swing':
      track('rotation', base.rotation, (i) => [
        { dt: 0, v: base.rotation + (i % 2 ? -1 : 1) * 4 * k },
        { dt: 0.3, v: base.rotation },
      ]);
      break;
    case 'blink':
      track('opacity', base.opacity, () => [
        { dt: 0, v: base.opacity * clamp(1 - 0.8 * k, 0, 1) },
        { dt: 0.14, v: base.opacity },
      ]);
      break;
  }
  return out;
}

/** Every n-th beat (n = 1, 2 or 4). */
export function everyNth(beats: number[], n: number): number[] {
  return beats.filter((_, i) => i % Math.max(1, n) === 0);
}
