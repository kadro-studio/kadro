// Pre-export check (batch B, B1b; design-b1b.md), the pure part: thresholds, what a small still shows, text in covered
// zones, and the findings. No DOM and no store: the unit check runs it in Node.
import { contentSize, layerBox, pointInBox, type Box } from './geometry';
import { propValue } from './keyframes';
import { resolveScene, type LayerPlan } from './scene';
import type { Clip, MediaAsset, Project } from './types';

/** Thresholds and sampling (design-b1b.md says why). */
export const PC = {
  /** Silence at the start: at least this long (s). */
  silenceMin: 0.5,
  /** A pixel is dark at or under this BT.709 luma (0..255): ffmpeg blackdetect's pix_th 0.10. */
  darkLuma: 25.5,
  /** A still is black when this share of its pixels is dark: blackdetect's pic_th 0.98. */
  blackShare: 0.98,
  /**
   * ... and under this share of its pixels is lit (its brightest channel, 0..255, at or over brightLuma: a red or blue
   * title has a low luma and is seen all the same): a short title on black lights well under 2 % of the frame and is
   * not a black start.
   */
  brightLuma: 128,
  brightShare: 0.001,
  /**
   * What is drawn over a black video start is a watermark or a logo, not a title, when it stays for at least this share
   * of the export: the start is black all the same.
   */
  overlayStay: 0.9,
  /** Black at the start: at least this long (s). */
  blackMin: 0.3,
  /** How much of the start is looked at for black (s), and the step between those stills (s). */
  blackWindow: 3,
  stillStep: 0.1,
  /** A bar pixel is within this of black or of the project background, per channel (0..255). */
  barTolerance: 10,
  /** A row or column is bar when this share of its pixels is. */
  barShare: 0.98,
  /** A side counts from this share of the frame. */
  barMin: 0.02,
  /** A still whose picture inside the bars is at least this dark cannot tell bars from a dark picture (or text on black). */
  darkInside: 0.5,
  /** Where the bars are looked for besides the start: shares of the range. */
  spread: [0.1, 0.3, 0.5, 0.7, 0.9],
  /** The longer side of the stills (px). */
  stillLong: 320,
  /** Loudness target (LUFS): the default of «Normalize loudness»; and how far off is far (LU). */
  loudTarget: -14,
  loudTolerance: 5,
  /** Text is in a covered zone when this share of its visible box is covered. */
  zoneShare: 0.1,
} as const;

/**
 * Length limits of the export presets, in seconds, by preset id. Neither the presets nor the update docs state a
 * platform's limit (2026-12-19), so none is set: add one with its source once the owner gives it.
 */
export const PRESET_LIMITS: Readonly<Record<string, number>> = {};

export type Side = 'top' | 'bottom' | 'left' | 'right';
export type ZoneId = 'tiktok' | 'reels' | 'shorts';
/** Covered shares of the frame (store/safezones.ts Zone). */
export interface ZoneShares {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export type Finding =
  | { kind: 'silence'; seconds: number; all: boolean }
  /** `capped`: still black after the window looked at; `all`: known to be black from the first moment of the export to its last. */
  | { kind: 'black'; seconds: number; capped: boolean; all: boolean }
  | { kind: 'bars'; sides: Side[]; at: number }
  | { kind: 'length'; seconds: number; limit: number }
  | { kind: 'loudness'; lufs: number; target: number; loud: boolean }
  | { kind: 'zone'; count: number; text: string; at: number; platforms: ZoneId[] }
  /**
   * A file whose reading broke off at timeline second `at`: damaged or incomplete, its picture will stand still (or its
   * sound on a speed curve be missing); `broke`: its decoder crashed or was ended, which tells nothing about the file.
   */
  | { kind: 'unread'; what: 'picture' | 'sound'; name: string; at: number; broke: boolean };

export interface StillLook {
  /** Dark, and nothing in it is lit. */
  black: boolean;
  /** At least PC.blackShare of it is dark, whatever is lit in the rest (a title, a watermark). */
  dark: boolean;
  /** Bar sizes as shares of the frame's height (top, bottom) and width (left, right); 0 = none. */
  bars: Record<Side, number>;
}

/** '#rrggbb' or '#rgb' to [r, g, b]; black when it cannot be read. */
export function hexRgb(hex: string): [number, number, number] {
  let h = String(hex ?? '').replace('#', '').trim();
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  if (!/^[0-9a-f]{6}/i.test(h)) return [0, 0, 0];
  const n = parseInt(h.slice(0, 6), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/**
 * What one still shows. `rgba` is w x h x 4 bytes; its rows run bottom-up when `bottomUp` (the compositor's rgba
 * readback). `bg` is the project's background colour: empty frame areas have it.
 */
export function lookAtStill(rgba: Uint8Array, w: number, h: number, bottomUp: boolean, bg: [number, number, number]): StillLook {
  const tol = PC.barTolerance;
  const rowBar = new Float64Array(h);
  const colBar = new Float64Array(w);
  const dark = new Uint8Array(w * h);
  let darkAll = 0;
  let brightAll = 0;
  for (let yb = 0; yb < h; yb++) {
    const y = bottomUp ? h - 1 - yb : yb;
    for (let x = 0; x < w; x++) {
      const i = (yb * w + x) * 4;
      const r = rgba[i];
      const g = rgba[i + 1];
      const b = rgba[i + 2];
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      if (luma <= PC.darkLuma) {
        dark[y * w + x] = 1;
        darkAll++;
      }
      if (Math.max(r, g, b) >= PC.brightLuma) brightAll++;
      const bar = (r <= tol && g <= tol && b <= tol) || (Math.abs(r - bg[0]) <= tol && Math.abs(g - bg[1]) <= tol && Math.abs(b - bg[2]) <= tol);
      if (bar) {
        rowBar[y]++;
        colBar[x]++;
      }
    }
  }
  const none: Record<Side, number> = { top: 0, bottom: 0, left: 0, right: 0 };
  const allDark = darkAll >= PC.blackShare * w * h;
  const black = allDark && brightAll < PC.brightShare * w * h;
  // A still this dark has no picture to tell bars from, also when a title keeps it from being black (a bold title on
  // black would pass for a small picture with bars all around it).
  if (allDark || w === 0 || h === 0) return { black, dark: allDark, bars: none };
  const run = (share: Float64Array, n: number, of: number, fromEnd: boolean) => {
    let k = 0;
    while (k < n && share[fromEnd ? n - 1 - k : k] >= PC.barShare * of) k++;
    return k;
  };
  const top = run(rowBar, h, w, false);
  // One colour all over (no picture at all): not bars.
  if (top >= h) return { black, dark: allDark, bars: none };
  const bottom = run(rowBar, h, w, true);
  const left = run(colBar, w, h, false);
  const right = run(colBar, w, h, true);
  // The picture inside the bars: when it is mostly dark itself, dark rows at its edge may be the picture. Rows that are
  // bar lines themselves (the rest of a bar below a title laid over it) are not the picture and do not count. Columns
  // always count: the gaps between letters of a title on black are bar columns, and the title is not a picture.
  let inside = 0;
  let darkIn = 0;
  for (let y = top; y < h - bottom; y++) {
    if (rowBar[y] >= PC.barShare * w) continue;
    for (let x = left; x < w - right; x++) {
      inside++;
      darkIn += dark[y * w + x];
    }
  }
  if (inside === 0 || darkIn >= PC.darkInside * inside) return { black, dark: allDark, bars: none };
  const keep = (px: number, of: number) => (px / of >= PC.barMin ? px / of : 0);
  return { black, dark: allDark, bars: { top: keep(top, h), bottom: keep(bottom, h), left: keep(left, w), right: keep(right, w) } };
}

/** Clips that can fill the frame with a picture: only around these is there anything to call a bar. */
export function isPicture(clip: Clip): boolean {
  return clip.type === 'video' || clip.type === 'image';
}

type Pose = Pick<LayerPlan, 'x' | 'y' | 'scale' | 'rotation'>;

/**
 * True when a box, turned or not, covers the frame but for a margin of PC.barMin: a gap that thin is not told as a bar
 * (a 480x848 clip in a 9:16 frame leaves 0.3 %).
 */
function coversFrame(b: Box, W: number, H: number): boolean {
  const mx = PC.barMin * W;
  const my = PC.barMin * H;
  return [mx, W - mx].every((x) => [my, H - my].every((y) => pointInBox(b, x, y)));
}

/** Which sides of the frame a box reaches (left, top, right, bottom), with the same margin as coversFrame. */
function sidesReached(b: Box, W: number, H: number): boolean[] {
  const [x0, y0, x1, y1] = boxBounds(b);
  const mx = PC.barMin * W;
  const my = PC.barMin * H;
  return [x0 <= mx, y0 <= my, x1 >= W - mx, y1 >= H - my];
}

/** True while the loop animation displaces, turns or shrinks a picture that covers the whole frame without it. */
function loopMoves(plan: LayerPlan, boxOf: (pose: Pose) => Box, W: number, H: number): boolean {
  const m = plan.loopMove;
  if (!m || (m.x === 0 && m.y === 0 && m.rotation === 0 && m.scale >= 1)) return false;
  return coversFrame(boxOf({ x: plan.x - m.x, y: plan.y - m.y, scale: plan.scale / m.scale, rotation: plan.rotation - m.rotation }), W, H);
}

/**
 * True while the picture is between two different keys of x, y, scale or rotation and reaches other sides of the frame
 * than at rest (before, between or after such spans). Off a side it reaches at rest, the bar there is the move's; on a
 * side it leaves empty at rest (a letterboxed clip that slides up into place), a bar of its own is hidden. A clip keyed
 * all through never rests: its stills are used as they are. A cut clip keeps the keys past its end, so a rest that
 * begins there is never on screen and does not count. Keys that change no side leave the stills in use too: a
 * letterboxed clip that zooms in slowly has its bars all the time, a sticker that slides over it has none to give.
 */
function keysMove(plan: LayerPlan, boxOf: (pose: Pose) => Box, W: number, H: number): boolean {
  const { clip, localTime: local } = plan;
  const spans: [number, number][] = [];
  for (const prop of ['x', 'y', 'scale', 'rotation'] as const) {
    const k = clip.keyframes[prop] ?? [];
    for (let i = 0; i + 1 < k.length; i++) if (k[i].v !== k[i + 1].v && k[i].ease !== 'hold') spans.push([k[i].t, k[i + 1].t]);
  }
  if (!spans.some(([a, b]) => local >= a && local < b)) return false;
  spans.sort((p, q) => p[0] - q[0]);
  const rests: number[] = [];
  let reach = 0;
  for (const [a, b] of spans) {
    if (a > reach + 1e-6 && reach < clip.duration - 1e-6) rests.push(reach);
    reach = Math.max(reach, b);
  }
  if (reach < clip.duration - 1e-6) rests.push(reach);
  const keyed = (at: number) => boxOf({ x: propValue(clip, 'x', at), y: propValue(clip, 'y', at), scale: propValue(clip, 'scale', at), rotation: propValue(clip, 'rotation', at) });
  const now = sidesReached(keyed(local), W, H);
  return rests.some((at) => sidesReached(keyed(at), W, H).some((reached, side) => reached !== now[side]));
}

/**
 * True when a visible clip is moving at timeline time `t`: inside its in or out animation or its transition (the
 * outgoing clip under a transition too), or while its loop animation takes a picture off the frame it covers
 * otherwise (loopMoves), or its keys move it to or off a side of the frame (keysMove). A still taken then can show the
 * background around a picture that fills the frame once it rests, so it is not looked at for bars.
 */
export function movingAt(project: Project, t: number, media: Map<string, MediaAsset>): boolean {
  const { width: W, height: H } = project.settings;
  return resolveScene(project, t, media).some((plan) => {
    const { clip, tail } = plan;
    if (tail) return true;
    if (isPicture(clip)) {
      const size = contentSize(clip, clip.mediaId ? media.get(clip.mediaId) : undefined, W, H);
      const boxOf = (pose: Pose) => layerBox({ ...plan, ...pose }, size, W, H);
      if (loopMoves(plan, boxOf, W, H) || keysMove(plan, boxOf, W, H)) return true;
    }
    const local = t - clip.start;
    // The spans as core/effects.ts clipAnimModifier and core/scene.ts resolveScene take them.
    const span = (a: { type: string; duration: number }) => (a.type !== 'none' ? Math.min(a.duration, clip.duration) : 0);
    return local < span(clip.animIn) || local < span(clip.transition) || clip.duration - local < span(clip.animOut);
  });
}

/** Silence at the start, from the sound pass's lead (s) and the export's length (s). */
export function silenceFinding(lead: number, duration: number): Finding | null {
  if (!(lead > 0)) return null;
  if (lead >= duration - 0.05) return { kind: 'silence', seconds: duration, all: true };
  return lead >= PC.silenceMin ? { kind: 'silence', seconds: lead, all: false } : null;
}

/**
 * Black at the start, from the start stills' black flags (one per PC.stillStep, from the start) and the export's length.
 * The flags reach the end of an export no longer than the window, unless a file broke off (its stills are not judged).
 * `empty`: nothing on the timeline draws in the export, so one that begins black is black to its end, however long.
 */
export function blackFinding(flags: boolean[], duration: number, empty = false): Finding | null {
  let n = 0;
  while (n < flags.length && flags[n]) n++;
  if (n === 0) return null;
  const through = n === flags.length;
  const seconds = through ? Math.min(duration, flags.length * PC.stillStep) : n * PC.stillStep;
  if (seconds < PC.blackMin - 1e-6) return null;
  const capped = through && duration > PC.blackWindow + 1e-6;
  return { kind: 'black', seconds, capped, all: through && (empty || (!capped && seconds >= duration - 1e-6)) };
}

/** Bars, from the stills looked at (timeline time `t`): the sides of the first still that has any. */
export function barsFinding(looks: { t: number; look: StillLook }[]): Finding | null {
  for (const { t, look } of [...looks].sort((a, b) => a.t - b.t)) {
    const sides = (['top', 'bottom', 'left', 'right'] as Side[]).filter((s) => look.bars[s] > 0);
    if (sides.length) return { kind: 'bars', sides, at: t };
  }
  return null;
}

/** Length over the preset's limit (s; none = no finding). */
export function lengthFinding(duration: number, limit: number | undefined): Finding | null {
  return limit && limit > 0 && duration > limit + 0.01 ? { kind: 'length', seconds: duration, limit } : null;
}

/** Loudness far from the target; none for silence. */
export function loudnessFinding(lufs: number): Finding | null {
  if (!Number.isFinite(lufs)) return null;
  const off = lufs - PC.loudTarget;
  return Math.abs(off) > PC.loudTolerance ? { kind: 'loudness', lufs, target: PC.loudTarget, loud: off > 0 } : null;
}

/** Axis-aligned bounds of an oriented box (project px): x0, y0, x1, y1. */
export function boxBounds(b: Box): [number, number, number, number] {
  const rad = (b.rotation * Math.PI) / 180;
  const c = Math.abs(Math.cos(rad));
  const s = Math.abs(Math.sin(rad));
  const hw = (b.w * c + b.h * s) / 2;
  const hh = (b.w * s + b.h * c) / 2;
  return [b.cx - hw, b.cy - hh, b.cx + hw, b.cy + hh];
}

/** The covered areas of a zone in a W x H frame: top band, bottom band, left margin and right column (x0, y0, x1, y1). */
export function zoneRects(z: ZoneShares, W: number, H: number): [number, number, number, number][] {
  const top = z.top * H;
  const bottom = H - z.bottom * H;
  return [
    [0, 0, W, top],
    [0, bottom, W, H],
    [0, top, z.left * W, bottom],
    [W - z.right * W, top, W, bottom],
  ];
}

/** Share (0..1) of a box's visible part (inside the frame) that a zone covers; 0 when nothing of it is visible. */
export function coveredShare(b: Box, z: ZoneShares, W: number, H: number): number {
  const [bx0, by0, bx1, by1] = boxBounds(b);
  const x0 = Math.max(0, bx0);
  const y0 = Math.max(0, by0);
  const x1 = Math.min(W, bx1);
  const y1 = Math.min(H, by1);
  const area = Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
  if (area <= 0) return 0;
  let covered = 0;
  for (const [rx0, ry0, rx1, ry1] of zoneRects(z, W, H)) {
    covered += Math.max(0, Math.min(x1, rx1) - Math.max(x0, rx0)) * Math.max(0, Math.min(y1, ry1) - Math.max(y0, ry0));
  }
  return covered / area;
}

/** The platforms whose covered zones hide at least PC.zoneShare of the box, in the order given. */
export function zonesHit(b: Box, W: number, H: number, zones: Record<ZoneId, ZoneShares>): ZoneId[] {
  return (Object.keys(zones) as ZoneId[]).filter((id) => coveredShare(b, zones[id], W, H) >= PC.zoneShare);
}
