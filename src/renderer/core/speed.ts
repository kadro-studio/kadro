// Clip speed over time. A clip plays its source at `clip.speed`; with a speed
// curve that is only the mean, and the speed at each moment is the mean times the
// curve's value there. Everything that maps clip time to source time goes
// through here, so a clip without a curve behaves exactly as it always did.
import { isDraft, isModified, original, type Draft } from 'immer';
import { clamp } from './time';
import type { WarpSegment } from '../../shared/api';
import type { Clip, SpeedPoint } from './types';

export type { WarpSegment };

export const MIN_SPEED = 0.1;
export const MAX_SPEED = 16;
/** Curve values further than this from the mean are not allowed. */
const MAX_RATIO = 64;
/**
 * Most points a curve keeps: a longer one is thinned when it is cleaned. Only a
 * hand-made file gets there; velocity on every beat of a 20-minute clip makes
 * about 10 000 points, and velocity is refused beyond half of this (store/speed.ts).
 */
export const MAX_CURVE_POINTS = 50_000;

/** Mean of a speed that goes from v0 to v1 evenly on a log scale. */
function logMean(v0: number, v1: number): number {
  const k = Math.log(v1 / v0);
  return Math.abs(k) < 1e-9 ? v0 : (v1 - v0) / k;
}

/** Integral of the speed over the first part `u` (0..1) of a segment of length dx. */
function segIntegral(dx: number, v0: number, v1: number, u: number): number {
  const k = Math.log(v1 / v0);
  if (Math.abs(k) < 1e-9) return dx * v0 * u;
  return (dx * v0 * (Math.exp(k * u) - 1)) / k;
}

/** Part u of a segment at which its integral reaches `y`. */
function segInverse(dx: number, v0: number, v1: number, y: number): number {
  const k = Math.log(v1 / v0);
  if (Math.abs(k) < 1e-9) return y / (dx * v0);
  return Math.log(1 + (y * k) / (dx * v0)) / k;
}

/**
 * Running integrals of a curve, so a lookup is a binary search instead of a walk
 * over all its points (velocity on every beat gives a long clip thousands, and the
 * timeline's waveform makes two lookups per pixel column).
 * - `seg[j]`: index of the first point of the j-th segment that has a width (the
 *   segments of no width, jumps, are skipped as the walks below skip them);
 * - `pre[j]`: the integral from 0 to the start of that segment; `pre[m]`: the whole curve's;
 * - `first`: index of the point the curve starts with (the last one at its first x).
 * The sums are made in the walks' order with their expression, so every lookup gives
 * bit for bit what the walk gives.
 */
interface CurveTable {
  m: number;
  seg: Int32Array;
  pre: Float64Array;
  first: number;
}

/**
 * One table per points array, made on first use. Curve arrays and their points are
 * never changed in place: they are replaced whole (cleanCurve, cutCurve, mirrorCurve,
 * setSpeedCurve) and frozen by immer. A WeakMap, never a property on the array: the
 * arrays are frozen, structured-cloned to the export side and saved as JSON. Null for
 * an array only the walks handle: fewer than two points, an x or v that is not a
 * finite number, a v of 0 or less, an x that goes back.
 */
const tables = new WeakMap<readonly SpeedPoint[], CurveTable | null>();

/**
 * The array the maths reads. Inside an immer recipe a clip's curve is a draft: a new
 * proxy in every recipe, and every point read through it becomes a proxy too, so each
 * pointer move of a trim rebuilt the table point by point through proxies. An unchanged
 * draft holds exactly its frozen base array (curves are never changed in place), and
 * that array's table is made once per drag. A changed draft is read as it is.
 */
function plain<T extends readonly unknown[] | undefined>(points: T): T {
  return isDraft(points) && !isModified(points) ? original<T>(points as Draft<T>) : points;
}

function tableOf(points: readonly SpeedPoint[]): CurveTable | null {
  let t = tables.get(points);
  if (t === undefined) {
    t = makeTable(points);
    tables.set(points, t);
  }
  return t;
}

function makeTable(points: readonly SpeedPoint[]): CurveTable | null {
  const n = points.length;
  if (n < 2) return null;
  for (let i = 0; i < n; i++) {
    const p = points[i];
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.v) || !(p.v > 0)) return null;
    if (i > 0 && p.x < points[i - 1].x) return null;
  }
  const seg = new Int32Array(n - 1);
  const pre = new Float64Array(n);
  let m = 0;
  let sum = 0;
  for (let i = 0; i < n - 1; i++) {
    const dx = points[i + 1].x - points[i].x;
    if (dx > 0) {
      seg[m] = i;
      pre[m] = sum;
      sum += dx * logMean(points[i].v, points[i + 1].v);
      m++;
    }
  }
  pre[m] = sum;
  return { m, seg, pre, first: lastAt(points, 0) };
}

/** Index of the last point sharing points[i].x (where points share an x, the later one wins). */
function lastAt(points: readonly SpeedPoint[], i: number): number {
  let j = i;
  while (j + 1 < points.length && points[j + 1].x === points[i].x) j++;
  return j;
}

/**
 * Index of the point the curve starts with: the last one at its first x. Its speed
 * also continues before the start; an earlier point at that x plays at no moment
 * (cleanCurve drops such points, so a stored curve starts at index 0).
 */
export function startIndex(points: readonly SpeedPoint[]): number {
  points = plain(points);
  const t = tableOf(points);
  return t ? t.first : lastAt(points, 0);
}

/** Integral of the curve from 0 to 1. */
export function curveMean(points: SpeedPoint[]): number {
  points = plain(points);
  const t = tableOf(points);
  if (t) return t.pre[t.m];
  let sum = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const dx = points[i + 1].x - points[i].x;
    if (dx > 0) sum += dx * logMean(points[i].v, points[i + 1].v);
  }
  return sum;
}

/**
 * Curve value at x; flat beyond the ends. Where points share an x (a jump) the later
 * one wins, and before the start the clip's starting value continues.
 */
export function curveValue(points: SpeedPoint[], x: number): number {
  points = plain(points);
  const n = points.length;
  if (x <= points[0].x) return points[startIndex(points)].v;
  if (x >= points[n - 1].x) return points[n - 1].v;
  const t = tableOf(points);
  if (t) {
    // How many segments start at or before x: the last of them holds x.
    let lo = 0;
    let hi = t.m;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (x >= points[t.seg[mid]].x) lo = mid + 1;
      else hi = mid;
    }
    if (lo === 0) return points[n - 1].v;
    const a = points[t.seg[lo - 1]];
    const b = points[t.seg[lo - 1] + 1];
    const u = (x - a.x) / (b.x - a.x);
    return a.v * Math.pow(b.v / a.v, u);
  }
  for (let i = n - 2; i >= 0; i--) {
    const a = points[i];
    const b = points[i + 1];
    if (x >= a.x && b.x > a.x) {
      const u = (x - a.x) / (b.x - a.x);
      return a.v * Math.pow(b.v / a.v, u);
    }
  }
  return points[n - 1].v;
}

/** Integral of the curve from 0 to x. Beyond the ends the edge value continues. */
export function curveIntegral(points: SpeedPoint[], x: number): number {
  points = plain(points);
  const n = points.length;
  if (x <= 0) return x * points[startIndex(points)].v;
  const t = tableOf(points);
  if (t) {
    // The first segment that x does not get past.
    let lo = 0;
    let hi = t.m;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (x >= points[t.seg[mid] + 1].x) lo = mid + 1;
      else hi = mid;
    }
    if (lo === t.m) return t.pre[t.m] + Math.max(0, x - points[n - 1].x) * points[n - 1].v;
    const a = points[t.seg[lo]];
    const b = points[t.seg[lo] + 1];
    const dx = b.x - a.x;
    return x > a.x ? t.pre[lo] + segIntegral(dx, a.v, b.v, (x - a.x) / dx) : t.pre[lo];
  }
  let sum = 0;
  for (let i = 0; i < n - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    const dx = b.x - a.x;
    if (dx <= 0) continue;
    if (x >= b.x) sum += dx * logMean(a.v, b.v);
    else if (x > a.x) return sum + segIntegral(dx, a.v, b.v, (x - a.x) / dx);
    else return sum;
  }
  return sum + Math.max(0, x - points[n - 1].x) * points[n - 1].v;
}

/** x at which the integral of the curve reaches y (the inverse of curveIntegral). */
export function curveInverse(points: SpeedPoint[], y: number): number {
  points = plain(points);
  const n = points.length;
  if (y <= 0) return y / points[startIndex(points)].v;
  const t = tableOf(points);
  if (t) {
    // The first segment by whose end the integral reaches y.
    let lo = 0;
    let hi = t.m;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (y <= t.pre[mid + 1]) hi = mid;
      else lo = mid + 1;
    }
    if (lo === t.m) return points[n - 1].x + (y - t.pre[t.m]) / points[n - 1].v;
    const a = points[t.seg[lo]];
    const b = points[t.seg[lo] + 1];
    const dx = b.x - a.x;
    return a.x + dx * clamp(segInverse(dx, a.v, b.v, y - t.pre[lo]), 0, 1);
  }
  let sum = 0;
  for (let i = 0; i < n - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    const dx = b.x - a.x;
    if (dx <= 0) continue;
    const part = dx * logMean(a.v, b.v);
    if (y <= sum + part) return a.x + dx * clamp(segInverse(dx, a.v, b.v, y - sum), 0, 1);
    sum += part;
  }
  return points[n - 1].x + (y - sum) / points[n - 1].v;
}

/**
 * A curve as stored: frozen, points and all, as every stored curve is (never changed in
 * place). An immer recipe then takes it in as it is, instead of walking all its points
 * to freeze them (tens of ms per trim move of a long velocity curve).
 */
function frozen(points: SpeedPoint[]): SpeedPoint[] {
  for (const p of points) Object.freeze(p);
  return Object.freeze(points) as SpeedPoint[];
}

/**
 * A usable curve from anything (a new one, made by a tool or the editor): points
 * sorted, ends at 0 and 1, values scaled so the mean is 1. Returns undefined for no
 * curve or a flat one. Points before the last one at x = 0 are dropped: the later
 * point wins there and its speed continues before the start, so they play at no
 * moment (and would make a flat curve look curved). A curve read from a file goes
 * through readCurve instead, which keeps it as stored.
 */
export function cleanCurve(raw: unknown): SpeedPoint[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  let pts: SpeedPoint[] = [];
  for (const p of plain(raw) as Partial<SpeedPoint>[]) {
    if (!p || typeof p.x !== 'number' || typeof p.v !== 'number' || !Number.isFinite(p.x) || !Number.isFinite(p.v) || p.v <= 0) continue;
    pts.push({ x: clamp(p.x, 0, 1), v: p.v });
  }
  if (pts.length === 0) return undefined;
  // A stable sort keeps the order of points that share an x (a jump).
  pts.sort((a, b) => a.x - b.x);
  if (pts[0].x > 0) pts.unshift({ x: 0, v: pts[0].v });
  if (pts[pts.length - 1].x < 1) pts.push({ x: 1, v: pts[pts.length - 1].v });
  // Absurd sizes only: every curve the app makes stays far below.
  if (pts.length > MAX_CURVE_POINTS) pts = thinCurve(pts);
  const mean = curveMean(pts);
  if (!(mean > 0)) return undefined;
  let out = pts.map((p) => ({ x: Math.round(p.x * 1e9) / 1e9, v: clamp(p.v / mean, 1 / MAX_RATIO, MAX_RATIO) }));
  // The points that play at no moment (also one that rounding put on x = 0), so the flatness
  // test starts where the curve does. The mean above already left them out.
  const first = lastAt(out, 0);
  if (first > 0) out = out.slice(first);
  if (out.every((p) => Math.abs(p.v - 1) < 1e-4)) return undefined;
  return frozen(out);
}

/**
 * How far from 1 the mean of an unclipped curve from cleanCurve can be. It rounds x
 * after dividing by the mean: moving point i by e_i (at most 5e-10) moves the mean by
 * e_i times the step between the means of the segments on either side (under 64), so
 * by less than 5e-10 * 64 * MAX_CURVE_POINTS = 1.6e-3 in all. A clipped curve has a
 * value at 1/MAX_RATIO or MAX_RATIO instead.
 */
const MEAN_SLACK = 0.01;

/**
 * A curve read from a file (normalizeProject). One that cleanCurve made (or mirrorCurve
 * turned around) is kept exactly as it is, so a project saves back byte for byte and
 * plays the same after every load. Every reader divides by the mean, so its scale
 * changes nothing, while dividing it by its mean again on each load moved the last bits
 * of its values (some curves never settled) and reshaped a curve clipped at the limits
 * (the clipped points stayed, the rest moved: a narrow spike on a 300 s clip moved its
 * frames by 50 ms). Such a curve has 2 to MAX_CURVE_POINTS points from x 0 to 1 in
 * order, values within the limits, is not flat from its start on, and has a mean within
 * MEAN_SLACK of 1 or a value at a limit. Points before its last one at x = 0 play at no
 * moment and are left out (what plays stays the same to the bit). Anything else is
 * cleaned as a new curve.
 */
export function readCurve(raw: unknown): SpeedPoint[] | undefined {
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > MAX_CURVE_POINTS) return cleanCurve(raw);
  const pts = plain(raw) as Partial<SpeedPoint>[];
  let prev = 0;
  for (const p of pts) {
    // Not-a-number fails these comparisons, and so does a point before the one ahead of it.
    if (!p || typeof p.x !== 'number' || typeof p.v !== 'number' || !(p.x >= prev && p.x <= 1) || !(p.v >= 1 / MAX_RATIO && p.v <= MAX_RATIO)) return cleanCurve(raw);
    prev = p.x;
  }
  if (pts[0].x !== 0 || prev !== 1) return cleanCurve(raw);
  const out = (pts as SpeedPoint[]).slice(lastAt(pts as SpeedPoint[], 0)).map((p) => ({ x: p.x, v: p.v }));
  let lo = Infinity;
  let hi = 0;
  let curved = false;
  for (const p of out) {
    lo = Math.min(lo, p.v);
    hi = Math.max(hi, p.v);
    // cleanCurve's own test of a flat curve.
    if (Math.abs(p.v - 1) >= 1e-4) curved = true;
  }
  if (out.length < 2 || !curved || !(lo < hi)) return cleanCurve(raw);
  if (!(Math.abs(curveMean(out) - 1) <= MEAN_SLACK || lo === 1 / MAX_RATIO || hi === MAX_RATIO)) return cleanCurve(raw);
  return frozen(out);
}

/**
 * A sorted curve of more than MAX_CURVE_POINTS points made shorter. Each run of
 * points at one x keeps its first and last, the only ones the maths reads, so a jump
 * stays a jump; then every k-th run is kept, and the last one. At most
 * MAX_CURVE_POINTS / 2 + 2 points, still from 0 to 1.
 */
function thinCurve(pts: SpeedPoint[]): SpeedPoint[] {
  // Where each run of points at one x starts.
  const starts: number[] = [];
  for (let i = 0; i < pts.length; i++) if (i === 0 || pts[i].x !== pts[i - 1].x) starts.push(i);
  const runs = starts.length;
  const k = Math.ceil(runs / (MAX_CURVE_POINTS / 4));
  const out: SpeedPoint[] = [];
  for (let r = 0; r < runs; r++) {
    if (r % k !== 0 && r !== runs - 1) continue;
    const first = starts[r];
    const last = (r + 1 < runs ? starts[r + 1] : pts.length) - 1;
    out.push(pts[first]);
    if (last > first) out.push(pts[last]);
  }
  return out;
}

/**
 * The curve over the part a..b of the clip (fractions of its length; beyond
 * 0..1 the edge speed continues), and that part's mean relative to the whole.
 */
export function cutCurve(points: SpeedPoint[], a: number, b: number): { points: SpeedPoint[] | undefined; mean: number } {
  points = plain(points);
  const span = b - a;
  if (!(span > 1e-9)) return { points: undefined, mean: curveValue(points, a) / (curveMean(points) || 1) };
  const out: SpeedPoint[] = [{ x: 0, v: curveValue(points, Math.max(a, 0)) }];
  if (a < 0) out.push({ x: Math.min(1, -a / span), v: points[startIndex(points)].v });
  // Points at the cut (or at the old start when the head is pulled out) are covered by the points above.
  for (const p of points) if (p.x > Math.max(a, 0) && p.x < b) out.push({ x: (p.x - a) / span, v: p.v });
  if (b > 1) out.push({ x: Math.max(0, (1 - a) / span), v: points[points.length - 1].v });
  // The value just before the cut, so a jump at the cut itself does not leak in.
  out.push({ x: 1, v: b > 1 ? points[points.length - 1].v : valueBefore(points, b) });
  const whole = curveMean(points) || 1;
  const mean = (curveIntegral(points, b) - curveIntegral(points, a)) / span / whole;
  return { points: cleanCurve(out), mean };
}

/** Curve value approaching x from the left. */
function valueBefore(points: SpeedPoint[], x: number): number {
  const t = tableOf(points);
  if (t) {
    // The first segment that ends at or after x; x is inside it, or on no segment's inside.
    let lo = 0;
    let hi = t.m;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (x <= points[t.seg[mid] + 1].x) hi = mid;
      else lo = mid + 1;
    }
    if (lo < t.m) {
      const a = points[t.seg[lo]];
      const b = points[t.seg[lo] + 1];
      if (x > a.x) return a.v * Math.pow(b.v / a.v, (x - a.x) / (b.x - a.x));
    }
    return curveValue(points, x);
  }
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    if (b.x > a.x && x > a.x && x <= b.x) return a.v * Math.pow(b.v / a.v, (x - a.x) / (b.x - a.x));
  }
  return curveValue(points, x);
}

export function hasCurve(c: Pick<Clip, 'speedCurve'>): boolean {
  return !!c.speedCurve && c.speedCurve.length >= 2;
}

/**
 * Frames per original frame of the copy a smoothed clip plays (Clip.smoothFactor);
 * 1 for every other clip. Only display, speed input and templates read it.
 */
export function smoothOf(c: Pick<Clip, 'smoothFactor'>): number {
  const k = c.smoothFactor;
  return typeof k === 'number' && Number.isFinite(k) && k > 1 ? k : 1;
}

/** The speed the viewer sees: a smoothed clip's stored speed counts the copy's extra frames. */
export function shownSpeed(c: Pick<Clip, 'speed' | 'smoothFactor'>): number {
  return c.speed / smoothOf(c);
}

type Timed = Pick<Clip, 'duration' | 'speed' | 'speedCurve'>;

/**
 * Source seconds played from the clip's in point by clip-local time `local`.
 * Before the clip and after it the speed of that edge continues (transition tails).
 */
export function sourceOffset(c: Timed, local: number): number {
  const pts = c.speedCurve;
  if (!pts || pts.length < 2 || !(c.duration > 0)) return local * c.speed;
  const k = c.speed / (curveMean(pts) || 1);
  return curveIntegral(pts, local / c.duration) * c.duration * k;
}

/** Clip-local time at which `offset` source seconds have played (the inverse of sourceOffset). */
export function localAtSource(c: Timed, offset: number): number {
  const pts = c.speedCurve;
  if (!pts || pts.length < 2 || !(c.duration > 0)) return offset / c.speed;
  const k = c.speed / (curveMean(pts) || 1);
  return curveInverse(pts, offset / (c.duration * k)) * c.duration;
}

/** Playback speed at clip-local time. */
export function speedAt(c: Timed, local: number): number {
  const pts = c.speedCurve;
  if (!pts || pts.length < 2 || !(c.duration > 0)) return c.speed;
  return (curveValue(pts, local / c.duration) * c.speed) / (curveMean(pts) || 1);
}

/** Source time shown at clip-local time. */
export function sourceTimeAt(c: Timed & Pick<Clip, 'in'>, local: number): number {
  return c.in + sourceOffset(c, local);
}

/** Timeline seconds the clip's left edge can still be pulled out: the source before its in point, at the starting speed. */
export function headRoom(c: Timed & Pick<Clip, 'in'>): number {
  return c.in / speedAt(c, 0);
}

/** Moves the start of the clip's content `shift` timeline seconds into the clip (negative: earlier). Mutates `in`, the curve and the speed, not the length. */
export function dropHead(c: Pick<Clip, 'in' | 'duration' | 'speed' | 'speedCurve'>, shift: number): void {
  if (hasCurve(c) && c.duration > 0) {
    c.in = Math.max(0, c.in + sourceOffset(c, shift));
    retimeCurve(c, shift / c.duration, 1);
  } else c.in = Math.max(0, c.in + shift * c.speed);
}

/**
 * The curve played backwards (for a reversed copy of the clip), its numbers kept as a
 * stored curve's are (readCurve). A jump at the end becomes one at the start, where the
 * earlier point plays at no moment, so that point is left out. Undefined when only a
 * flat line is left (the clip plays its mean speed).
 */
export function mirrorCurve(points: SpeedPoint[]): SpeedPoint[] | undefined {
  return readCurve(
    plain(points)
      .map((p) => ({ x: 1 - p.x, v: p.v }))
      .reverse(),
  );
}

/**
 * Slowest and fastest speed the clip reaches. Points that play at no moment are left
 * out: an earlier point at the start's x, and the inside of a run of three or more
 * points at one x (only the first and the last of a run are reached).
 */
export function speedRange(c: Timed): { min: number; max: number } {
  const pts = plain(c.speedCurve);
  if (!pts || pts.length < 2) return { min: c.speed, max: c.speed };
  const k = c.speed / (curveMean(pts) || 1);
  let min = Infinity;
  let max = 0;
  const n = pts.length;
  for (let i = startIndex(pts); i < n; i++) {
    if (i > 0 && i < n - 1 && pts[i - 1].x === pts[i].x && pts[i + 1].x === pts[i].x) continue;
    const v = pts[i].v * k;
    min = Math.min(min, v);
    max = Math.max(max, v);
  }
  return { min, max };
}

/**
 * Keeps a curve playable: scales its swing down until the slowest and fastest
 * moments fit the speed limits (`min`..`max`, normally MIN_SPEED..MAX_SPEED) at
 * the given mean speed. Undefined for no curve, or when even the 12th squeeze
 * still leaves the limits (the mean is too close to a limit for this curve).
 */
export function fitCurve(points: SpeedPoint[], mean: number, min = MIN_SPEED, max = MAX_SPEED): SpeedPoint[] | undefined {
  let pts = cleanCurve(points);
  if (!pts) return undefined;
  // A loop, not Math.min(...): spreading a long curve into arguments overflows the stack.
  const fits = (c: SpeedPoint[]) => {
    let lo = Infinity;
    let hi = -Infinity;
    for (const p of c) {
      if (p.v < lo) lo = p.v;
      if (p.v > hi) hi = p.v;
    }
    return lo * mean >= min - 1e-6 && hi * mean <= max + 1e-6;
  };
  for (let i = 0; i < 12; i++) {
    if (fits(pts)) return pts;
    // Pull every value towards the mean on a log scale, then renormalise.
    const squeezed = cleanCurve(pts.map((p) => ({ x: p.x, v: Math.pow(p.v, 0.85) })));
    if (!squeezed) return undefined;
    pts = squeezed;
  }
  return fits(pts) ? pts : undefined;
}

/** Cuts the clip's curve to the part a..b of its length and folds that part's mean into `speed`. Mutates. */
export function retimeCurve(c: Pick<Clip, 'speed' | 'speedCurve'>, a: number, b: number): void {
  const pts = c.speedCurve;
  if (!pts || pts.length < 2) return;
  const cut = cutCurve(pts, a, b);
  c.speed = clamp(c.speed * cut.mean, MIN_SPEED / 4, MAX_SPEED * 4);
  if (cut.points) c.speedCurve = cut.points;
  else delete c.speedCurve;
}


/**
 * The clip's timing from `from` to `to` (clip-local seconds, may run past the
 * end) as segments of evenly changing speed, for the export decoder.
 */
export function warpSegments(c: Timed, from: number, to: number): WarpSegment[] {
  const pts = plain(c.speedCurve);
  if (!pts || pts.length < 2 || !(c.duration > 0) || to <= from) return [];
  const k = c.speed / (curveMean(pts) || 1);
  const d = c.duration;
  // Before the clip its starting speed continues, as in sourceOffset.
  const start = pts[startIndex(pts)].v;
  const cuts = [from];
  for (const p of pts) {
    const t = p.x * d;
    if (t > from + 1e-9 && t < to - 1e-9 && t - cuts[cuts.length - 1] > 1e-9) cuts.push(t);
  }
  cuts.push(to);
  const s0 = sourceOffset(c, from);
  const out: WarpSegment[] = [];
  for (let i = 0; i < cuts.length - 1; i++) {
    const a = cuts[i];
    const b = cuts[i + 1];
    // Values just inside the segment, so jumps at its edges stay sharp.
    const va = (a < 0 ? start : a >= d ? pts[pts.length - 1].v : curveValue(pts, a / d)) * k;
    const vb = (b <= 0 ? start : b > d ? pts[pts.length - 1].v : valueBefore(pts, b / d)) * k;
    out.push({ t: a - from, d: b - a, s: sourceOffset(c, a) - s0, v0: va, v1: vb });
  }
  return out;
}
