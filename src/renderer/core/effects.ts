import { boxIris, combine, circleWipe, clockWipe, identity, linearWipe, type Modifier } from './modifiers';
import type { Adjust, Clip } from './types';

// ---------------------------------------------------------------------------
// Colour filter presets ("looks"). A preset adds adjustment values scaled by
// the clip's filter amount, optionally colourising the image.

export interface FilterPreset {
  id: string;
  adjust: Partial<Adjust>;
  colorize?: { color: [number, number, number]; amount: number };
  /** CSS filter approximating the look for the preset thumbnail. */
  swatch: string;
}

export const FILTERS: FilterPreset[] = [
  { id: 'none', adjust: {}, swatch: 'none' },
  { id: 'vivid', adjust: { saturation: 45, contrast: 15 }, swatch: 'saturate(1.7) contrast(1.15)' },
  { id: 'warm', adjust: { temperature: 35, saturation: 8 }, swatch: 'sepia(0.3) saturate(1.3)' },
  { id: 'cool', adjust: { temperature: -35, tint: -5 }, swatch: 'hue-rotate(20deg) saturate(0.9)' },
  { id: 'bw', adjust: { saturation: -100, contrast: 10 }, swatch: 'grayscale(1) contrast(1.1)' },
  { id: 'noir', adjust: { saturation: -100, contrast: 45, exposure: -10, vignette: 45 }, swatch: 'grayscale(1) contrast(1.6) brightness(0.85)' },
  { id: 'sepia', adjust: { contrast: 5 }, colorize: { color: [1.0, 0.78, 0.52], amount: 0.9 }, swatch: 'sepia(1)' },
  { id: 'vintage', adjust: { contrast: -15, saturation: -30, temperature: 25, vignette: 35, shadows: 15 }, swatch: 'sepia(0.45) contrast(0.85) saturate(0.8)' },
  { id: 'cinematic', adjust: { contrast: 25, saturation: -15, temperature: -12, highlights: -15, shadows: -10, vignette: 25 }, swatch: 'contrast(1.25) saturate(0.85) hue-rotate(-8deg)' },
  { id: 'faded', adjust: { contrast: -30, shadows: 30, saturation: -20 }, swatch: 'contrast(0.7) brightness(1.1) saturate(0.8)' },
  { id: 'dramatic', adjust: { contrast: 50, saturation: -25, exposure: -10, vignette: 30 }, swatch: 'contrast(1.5) saturate(0.75) brightness(0.9)' },
  { id: 'sunset', adjust: { temperature: 50, tint: 15, saturation: 20, highlights: 10 }, swatch: 'sepia(0.4) saturate(1.6) hue-rotate(-15deg)' },
  { id: 'neon', adjust: { tint: 40, temperature: -30, saturation: 30, contrast: 20 }, swatch: 'hue-rotate(40deg) saturate(1.8) contrast(1.2)' },
  { id: 'forest', adjust: { tint: -30, saturation: 10, temperature: 5 }, swatch: 'hue-rotate(-25deg) saturate(1.2)' },
  { id: 'dream', adjust: { brightness: 10, contrast: -20, saturation: 10, blur: 3 }, swatch: 'brightness(1.1) contrast(0.8) blur(0.6px)' },
  { id: 'duotone', adjust: { contrast: 20 }, colorize: { color: [0.55, 0.75, 1.0], amount: 0.85 }, swatch: 'grayscale(1) sepia(1) hue-rotate(170deg) saturate(2)' },
];

export const FILTER_MAP = new Map(FILTERS.map((f) => [f.id, f]));

/** Clip adjustment combined with its filter preset. */
export function effectiveAdjust(clip: Clip): { adjust: Adjust; colorize: [number, number, number, number] | null } {
  const preset = FILTER_MAP.get(clip.filter.id);
  if (!preset || preset.id === 'none') return { adjust: clip.adjust, colorize: null };
  const k = clip.filter.amount / 100;
  const adjust = { ...clip.adjust };
  for (const [key, v] of Object.entries(preset.adjust) as [keyof Adjust, number][]) {
    adjust[key] = adjust[key] + v * k;
  }
  const colorize = preset.colorize ? ([...preset.colorize.color, preset.colorize.amount * k] as [number, number, number, number]) : null;
  return { adjust, colorize };
}

// ---------------------------------------------------------------------------
// In/out animations. `p` goes 0 (hidden) -> 1 (fully shown).

export const ANIMATIONS = [
  'none', 'fade', 'slideLeft', 'slideRight', 'slideUp', 'slideDown',
  'zoomIn', 'zoomOut', 'pop', 'spin', 'blur', 'drop',
  'whipLeft', 'whipRight', 'zoomBlur', 'shake', 'flicker', 'swing', 'typewriter',
  'slam', 'bounce', 'elastic', 'roll', 'rise', 'glitch', 'flash', 'wipe', 'iris',
] as const;
export type AnimationType = (typeof ANIMATIONS)[number];

const easeOutCubic = (p: number) => 1 - Math.pow(1 - p, 3);
const easeInOut = (p: number) => (p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2);
const backOut = (p: number) => {
  const c1 = 1.70158;
  const c3 = c1 + 1;
  return 1 + c3 * Math.pow(p - 1, 3) + c1 * Math.pow(p - 1, 2);
};
const bounceOut = (p: number) => {
  const n1 = 7.5625;
  const d1 = 2.75;
  if (p < 1 / d1) return n1 * p * p;
  if (p < 2 / d1) return n1 * (p -= 1.5 / d1) * p + 0.75;
  if (p < 2.5 / d1) return n1 * (p -= 2.25 / d1) * p + 0.9375;
  return n1 * (p -= 2.625 / d1) * p + 0.984375;
};

const elasticOut = (p: number) => (p <= 0 ? 0 : p >= 1 ? 1 : Math.pow(2, -10 * p) * Math.sin((p * 10 - 0.75) * ((2 * Math.PI) / 3)) + 1);
/** Repeatable pseudo-random number 0..1. */
const noise = (a: number, b = 0) => {
  const s = Math.sin(a * 12.9898 + b * 78.233) * 43758.5453;
  return s - Math.floor(s);
};

export function animationModifier(type: string, rawP: number): Modifier {
  const m = identity();
  const p = Math.min(1, Math.max(0, rawP));
  const e = easeOutCubic(p);
  switch (type) {
    case 'slam':
      // Flies in from close up and stops dead, a little too far at first.
      m.scale = 1 + 1.8 * Math.pow(1 - p, 3) - 0.06 * Math.sin(p * Math.PI) * (1 - p);
      m.blur = Math.pow(1 - p, 2) * 45;
      m.opacity = Math.min(1, p * 5);
      break;
    case 'bounce':
      m.scale = Math.max(0.001, bounceOut(p));
      m.opacity = Math.min(1, p * 5);
      break;
    case 'elastic':
      m.scale = Math.max(0.001, elasticOut(p));
      m.opacity = Math.min(1, p * 5);
      break;
    case 'roll':
      m.dx = -(1 - e) * 0.45;
      m.rotation = -(1 - e) * 140;
      m.opacity = Math.min(1, p * 3);
      break;
    case 'rise':
      m.dy = (1 - e) * 0.14;
      m.blur = (1 - e) * 40;
      m.opacity = e;
      break;
    case 'glitch': {
      // Jumps about and blinks in steps before it locks in place.
      const step = Math.floor(p * 12);
      const k = p >= 0.92 ? 0 : 1 - p;
      m.dx = (noise(step, 1) - 0.5) * 0.09 * k;
      m.dy = (noise(step, 2) - 0.5) * 0.03 * k;
      m.opacity = p >= 0.92 ? 1 : noise(step, 3) > 0.3 ? Math.min(1, 0.4 + p) : 0.05;
      break;
    }
    case 'flash':
      m.fade = [1, 1, 1, Math.pow(1 - p, 2)];
      m.opacity = Math.min(1, p * 8);
      break;
    // These two reveal the layer across its own box, wherever it sits and however big it is.
    case 'wipe':
      m.boxMask = linearWipe(1, 0, e);
      break;
    case 'iris':
      m.boxMask = boxIris(e);
      break;
    case 'fade':
      m.opacity = e;
      break;
    case 'slideLeft':
      m.dx = -(1 - e) * 0.3;
      m.opacity = Math.min(1, p * 2);
      break;
    case 'slideRight':
      m.dx = (1 - e) * 0.3;
      m.opacity = Math.min(1, p * 2);
      break;
    case 'slideUp':
      m.dy = (1 - e) * 0.3;
      m.opacity = Math.min(1, p * 2);
      break;
    case 'slideDown':
      m.dy = -(1 - e) * 0.3;
      m.opacity = Math.min(1, p * 2);
      break;
    case 'zoomIn':
      m.scale = 0.4 + 0.6 * e;
      m.opacity = e;
      break;
    case 'zoomOut':
      m.scale = 1.6 - 0.6 * e;
      m.opacity = e;
      break;
    case 'pop':
      m.scale = Math.max(0.001, backOut(p));
      m.opacity = Math.min(1, p * 3);
      break;
    case 'spin':
      m.rotation = -(1 - e) * 180;
      m.scale = Math.max(0.001, e);
      m.opacity = e;
      break;
    case 'blur':
      m.blur = (1 - e) * 60;
      m.opacity = e;
      break;
    case 'drop':
      m.dy = -(1 - bounceOut(p)) * 0.5;
      m.opacity = Math.min(1, p * 4);
      break;
    case 'whipLeft':
    case 'whipRight': {
      // A fast throw with motion blur that settles sharply.
      const fast = 1 - Math.pow(1 - p, 5);
      m.dx = (type === 'whipLeft' ? -1 : 1) * (1 - fast) * 0.7;
      m.blur = (1 - fast) * 70;
      m.opacity = Math.min(1, p * 3);
      break;
    }
    case 'zoomBlur':
      m.scale = 1 + (1 - e) * 0.6;
      m.blur = (1 - e) * 55;
      m.opacity = Math.min(1, p * 2);
      break;
    case 'shake':
      m.dx = Math.sin(p * 42) * (1 - p) * 0.035;
      m.dy = Math.cos(p * 37) * (1 - p) * 0.02;
      m.rotation = Math.sin(p * 31) * (1 - p) * 4;
      m.opacity = Math.min(1, p * 4);
      break;
    case 'flicker': {
      // Blinks on and off a few times before it stays.
      const step = Math.floor(p * 10);
      m.opacity = p >= 0.8 ? 1 : step % 3 === 1 ? 0.08 : Math.min(1, 0.35 + p);
      break;
    }
    case 'swing':
      m.rotation = -24 * (1 - p) * Math.cos(p * Math.PI * 3);
      m.opacity = Math.min(1, p * 3);
      break;
    case 'typewriter':
      m.reveal = p;
      break;
  }
  return m;
}

/** Combined in/out animation modifier at clip-local time. */
export function clipAnimModifier(clip: Clip, local: number): Modifier {
  let m = identity();
  const dIn = Math.min(clip.animIn.duration, clip.duration);
  if (clip.animIn.type !== 'none' && dIn > 0 && local < dIn) {
    m = combine(m, animationModifier(clip.animIn.type, local / dIn));
  }
  const dOut = Math.min(clip.animOut.duration, clip.duration);
  const remaining = clip.duration - local;
  if (clip.animOut.type !== 'none' && dOut > 0 && remaining < dOut) {
    m = combine(m, animationModifier(clip.animOut.type, Math.max(0, remaining) / dOut));
  }
  return m;
}

// ---------------------------------------------------------------------------
// Loop animations: they repeat for as long as the clip is shown.

export const LOOPS = ['none', 'pulse', 'punch', 'heartbeat', 'wobble', 'swing', 'float', 'bounce', 'jitter', 'blink', 'spin'] as const;
export type LoopType = (typeof LOOPS)[number];

/**
 * Loops whose cycle starts with a jump, a hit: punch (zoom 1.00 to 1.14), heartbeat
 * (1.00 to 1.08) and blink (opacity 1 to 0.4). A motion-blur sample of such a loop
 * never crosses a cycle start its frame has not crossed, so the jump stays a cut.
 * The others are seamless at the cycle start and are sampled at their own moment.
 */
export const LOOP_HITS: ReadonlySet<string> = new Set(['punch', 'heartbeat', 'blink']);

/**
 * A loop animation at `phase` (0..1 through one cycle). `cycle` is the cycle's
 * number, for moves that differ from cycle to cycle; `amount` scales the move
 * (1 = as designed). Every loop starts its cycle with its accent, so a loop
 * that follows the beat hits on the beat.
 */
export function loopModifier(type: string, phase: number, cycle: number, amount = 1): Modifier {
  const m = identity();
  const p = phase - Math.floor(phase);
  const a = Math.min(3, Math.max(0, amount));
  const turn = 2 * Math.PI * p;
  switch (type) {
    case 'pulse':
      // Breathing: largest at the start of the cycle.
      m.scale = 1 + 0.06 * a * (0.5 + 0.5 * Math.cos(turn));
      break;
    case 'punch':
      // A hit that settles: the zoom of a beat.
      m.scale = 1 + 0.14 * a * Math.exp(-p * 7);
      break;
    case 'heartbeat': {
      const bump = (c: number) => Math.exp(-(((p - c) / 0.055) ** 2));
      m.scale = 1 + 0.11 * a * (bump(0.03) + 0.65 * bump(0.24));
      break;
    }
    case 'wobble':
      m.rotation = 3 * a * Math.sin(turn);
      break;
    case 'swing':
      m.rotation = 7 * a * Math.sin(turn);
      m.dx = 0.012 * a * Math.sin(turn);
      break;
    case 'float':
      m.dy = -0.014 * a * Math.sin(turn);
      m.dx = 0.006 * a * Math.sin(2 * turn + 1);
      break;
    case 'bounce':
      m.dy = -0.035 * a * Math.abs(Math.sin(Math.PI * p));
      break;
    case 'jitter': {
      // A new place eight times a cycle.
      const step = Math.floor(p * 8) + cycle * 8;
      m.dx = (noise(step, 1) - 0.5) * 0.014 * a;
      m.dy = (noise(step, 2) - 0.5) * 0.014 * a;
      m.rotation = (noise(step, 3) - 0.5) * 1.6 * a;
      break;
    }
    case 'blink':
      m.opacity = 1 - Math.min(0.95, 0.6 * a) * Math.exp(-p * 9);
      break;
    case 'spin':
      m.rotation = 360 * p;
      break;
  }
  return m;
}

// ---------------------------------------------------------------------------
// Transitions between the previous clip on a track (A) and this clip (B).

export const TRANSITIONS = [
  'none', 'dissolve', 'fadeBlack', 'fadeWhite',
  'wipeRight', 'wipeLeft', 'wipeDown', 'wipeUp', 'wipeDiagonal',
  'slideLeft', 'slideRight', 'slideUp', 'slideDown',
  'pushLeft', 'pushRight', 'pushUp', 'pushDown',
  'zoomIn', 'zoomOut', 'iris', 'clock', 'blur', 'spin',
] as const;
export type TransitionType = (typeof TRANSITIONS)[number];

export function transitionModifiers(type: string, rawP: number, aspect: number): { a: Modifier; b: Modifier } {
  const a = identity();
  const b = identity();
  const p = Math.min(1, Math.max(0, rawP));
  const e = easeInOut(p);
  switch (type) {
    case 'dissolve':
      b.opacity = p;
      break;
    case 'fadeBlack':
    case 'fadeWhite': {
      const c = type === 'fadeBlack' ? 0 : 1;
      if (p < 0.5) {
        a.fade = [c, c, c, p * 2];
        b.opacity = 0;
      } else {
        a.opacity = 0;
        b.fade = [c, c, c, (1 - p) * 2];
      }
      break;
    }
    case 'wipeRight':
      b.mask = linearWipe(1, 0, e);
      break;
    case 'wipeLeft':
      b.mask = linearWipe(-1, 0, e);
      break;
    case 'wipeDown':
      b.mask = linearWipe(0, 1, e);
      break;
    case 'wipeUp':
      b.mask = linearWipe(0, -1, e);
      break;
    case 'wipeDiagonal':
      b.mask = linearWipe(1, 1, e);
      break;
    case 'slideLeft':
      b.dx = 1 - e;
      break;
    case 'slideRight':
      b.dx = -(1 - e);
      break;
    case 'slideUp':
      b.dy = 1 - e;
      break;
    case 'slideDown':
      b.dy = -(1 - e);
      break;
    case 'pushLeft':
      a.dx = -e;
      b.dx = 1 - e;
      break;
    case 'pushRight':
      a.dx = e;
      b.dx = -(1 - e);
      break;
    case 'pushUp':
      a.dy = -e;
      b.dy = 1 - e;
      break;
    case 'pushDown':
      a.dy = e;
      b.dy = -(1 - e);
      break;
    case 'zoomIn':
      a.scale = 1 + e;
      a.opacity = 1 - e;
      b.scale = 0.8 + 0.2 * e;
      b.opacity = e;
      break;
    case 'zoomOut':
      a.scale = 1 - 0.3 * e;
      b.scale = 1.4 - 0.4 * e;
      b.opacity = e;
      break;
    case 'iris':
      b.mask = circleWipe(e, aspect);
      break;
    case 'clock':
      b.mask = clockWipe(p);
      break;
    case 'blur':
      a.blur = e * 60;
      b.blur = (1 - e) * 60;
      b.opacity = e;
      break;
    case 'spin':
      b.rotation = (1 - e) * -120;
      b.scale = Math.max(0.001, e);
      b.opacity = Math.min(1, p * 2);
      break;
  }
  return { a, b };
}
