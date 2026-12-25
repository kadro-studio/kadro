// Seamless loop (batch B, B2): the start of the video cross-fades over its end, picture and sound, so a replayed
// short runs on without a seam. Pure: applyLoop mutates the project it is given (an immer draft inside edit(), or a
// plain object in the unit check) and checks everything before its first change.
//
// With T the project end rounded up to a frame and L the overlap (whole frames): clips that cross L are cut there
// with the existing split, everything that started before L is lifted onto twin tracks at T - 2L + its start, and
// everything else moves left by L. The new length is T - L. The lifted clips fade in (opacity and volume keys) over
// L - 1 frame, so the last frame is the start at L - 1 frame and the replay goes on with frame L; the sound of the
// old end fades out over the same frames. The picture's fade starts one frame before the overlap, so its n frames
// show the start at 1/n ... 1. A still element that is on screen all along is not faded (see applyLoop). Starts
// that lie on a frame stay on one bit for bit, and no end lies past the time of its frame. See
// NOTES\batch-B\design-b2.md.
import { evalKeyframes } from './keyframes';
import { splitLinked } from './links';
import { clipEnd, makeTrack, mediaMap, nextTrackName, projectDuration, sortClips } from './project';
import { clipHasAudio } from './scene';
import { EPS } from './time';
import type { Clip, Keyframe, Project, Track } from './types';

/** Shortest overlap offered, seconds (and never under 2 frames: one to fade over, one at full). */
export const LOOP_MIN = 0.1;
/** Overlap offered first, seconds: short enough not to ghost fast motion. */
export const LOOP_DEFAULT = 0.5;
/** Clips this close to the cut count as starting or ending on it (seconds). */
const TOL = 1e-4;
/** A ramp with more steps than this, on sound with keys of its own, is not sampled every frame (see scaleEnvelope). */
const RAMP_STEPS = 32;

export interface LoopLimits {
  /** Project end in frames, rounded up. */
  frames: number;
  /** Overlap bounds and default, in frames; max < min means the project is too short. */
  min: number;
  max: number;
  def: number;
}

/** Overlap limits: from LOOP_MIN to a third of the project, so at least half of the result plays without the dissolve. */
export function loopLimits(p: Project): LoopLimits {
  const fps = p.settings.fps;
  // Rounded up, so a float error just above a frame does not add one.
  const frames = Math.max(0, Math.ceil(projectDuration(p) * fps - 1e-3));
  const min = Math.max(2, Math.round(LOOP_MIN * fps));
  const max = Math.floor(frames / 3);
  const def = Math.min(max, Math.max(min, Math.round(LOOP_DEFAULT * fps)));
  return { frames, min, max, def };
}

/** Seconds as typed ("0,5", "0.5", ".5", "1 s", "1 сек."); NaN for anything but one number and its unit ("0.50,7"). */
export function parseSeconds(text: string): number {
  const m = /^\s*(\d+(?:[.,]\d*)?|[.,]\d+)\s*(?:(?:s|secs?|seconds?|с|сек|секунд[аиыу]?)\.?)?\s*$/i.exec(text);
  return m ? Number(m[1].replace(',', '.')) : NaN;
}

export type LoopProblem = 'tooShort' | 'locked' | 'emptyStart';

export type LoopResult =
  | { ok: false; problem: LoopProblem; track?: string }
  | { ok: true; overlap: number; length: number; lifted: string[]; twins: string[] };

/** Why the loop cannot be made with an overlap of `n` frames (clamped to the limits), or null. Changes nothing. */
export function loopProblem(p: Project, n?: number): Exclude<LoopResult, { ok: true }> | null {
  const lim = loopLimits(p);
  if (lim.max < lim.min) return { ok: false, problem: 'tooShort' };
  // Moving everything but a locked track would break the sync between tracks.
  const locked = p.tracks.find((tr) => tr.locked && tr.clips.length > 0);
  if (locked) return { ok: false, problem: 'locked', track: locked.name };
  if (n === undefined) return null;
  const L = clampFrames(n, lim) / p.settings.fps;
  if (!p.tracks.some((tr) => tr.clips.some((c) => c.start < L - TOL))) return { ok: false, problem: 'emptyStart' };
  return null;
}

function clampFrames(n: number, lim: LoopLimits): number {
  return Number.isFinite(n) ? Math.min(lim.max, Math.max(lim.min, Math.round(n))) : lim.def;
}

/**
 * Multiplies a clip's opacity or volume by a gain that is `g0` up to clip time `a`, changes linearly to `g1` at `b`
 * and stays `g1` after. A clip without keys for it gets two linear keys; a clip with keys keeps them, scaled, and
 * [a, b] is sampled every `step` seconds, so the product follows the clip's own automation. A ramp on sound that is
 * longer than RAMP_STEPS steps gets the clip's own key times and RAMP_STEPS even steps instead. That is not for the
 * export's sake, which takes any number of volume keys (volumeExpr in src/main/render.ts): a key on every frame is
 * hundreds of marks on the clip and in the project file, and more of them add nothing to hear. Between two of these
 * keys the clip's own volume is a straight line too, so the sound is off by at most 1/128 of its change there.
 */
export function scaleEnvelope(c: Clip, prop: 'opacity' | 'volume', a: number, b: number, g0: number, g1: number, step: number): void {
  const d = c.duration;
  const gain = (t: number) => (t <= a ? g0 : t >= b ? g1 : g0 + ((g1 - g0) * (t - a)) / (b - a));
  const lo = Math.min(d, Math.max(0, a));
  const hi = Math.min(d, Math.max(lo, b));
  // The gain is linear in between, so 1 at both ends means 1 all along the clip.
  if (Math.abs(gain(lo) - 1) < 1e-9 && Math.abs(gain(hi) - 1) < 1e-9) return;
  const old = c.keyframes[prop];
  if (!old || old.length === 0) {
    const base = prop === 'volume' ? c.volume : c.transform.opacity;
    const keys: Keyframe[] = [{ t: lo, v: base * gain(lo), ease: 'linear' }];
    if (hi - lo > EPS) keys.push({ t: hi, v: base * gain(hi), ease: 'linear' });
    c.keyframes[prop] = keys;
    return;
  }
  const plain = old.map((k) => ({ t: k.t, v: k.v, ease: k.ease }));
  // Keys outside the clip (left there by a split) are scaled as the clip's nearest edge, so the values inside stay right.
  const atEdge = (t: number) => gain(Math.min(d, Math.max(0, t)));
  const scaled = (k: Keyframe): Keyframe => ({ ...k, v: k.v * atEdge(k.t) });
  if (hi - lo <= EPS) {
    // The ramp lies outside the clip: one gain all along it.
    c.keyframes[prop] = plain.map(scaled);
    return;
  }
  const keys: Keyframe[] = plain.filter((k) => k.t < lo - EPS || k.t > hi + EPS).map(scaled);
  const at = (t: number): Keyframe => ({ t, v: evalKeyframes(plain, t) * gain(t), ease: 'linear' });
  if (prop === 'volume' && (hi - lo) / step > RAMP_STEPS + 0.5) {
    const times = plain.map((k) => k.t).filter((t) => t > lo + EPS && t < hi - EPS);
    for (let i = 0; i < RAMP_STEPS; i++) times.push(lo + ((hi - lo) * i) / RAMP_STEPS);
    times.sort((x, y) => x - y);
    for (let i = 0; i < times.length; i++) if (i === 0 || times[i] - times[i - 1] > EPS) keys.push(at(times[i]));
  } else {
    for (let i = 0; lo + i * step < hi - EPS; i++) keys.push(at(lo + i * step));
  }
  keys.push(at(hi));
  keys.sort((x, y) => x.t - y.t);
  c.keyframes[prop] = keys;
}

/** The frame a time lies on, or null between frames (the tolerance of the export's frame times, exporter.ts). */
function frameOf(t: number, fps: number): number | null {
  const k = Math.round(t * fps);
  return Math.abs(t * fps - k) < 1e-6 ? k : null;
}

/**
 * Shortens, by a rounding step, a clip that ends on a frame but whose end as a sum (start + duration, rounded on
 * its own) lies just past that frame's time k / fps: the export draws the frame at exactly that time and would
 * still find this clip there, one frame past its last, in front of the clip that starts on it.
 */
function endOnFrame(c: Clip, fps: number): void {
  const k = frameOf(clipEnd(c), fps);
  if (k === null) return;
  const g = k / fps;
  if (clipEnd(c) <= g) return;
  let d = g - c.start;
  if (d <= 0) return;
  if (c.start + d > g) d *= 1 - Number.EPSILON;
  c.duration = d;
}

/** A picture that looks the same for as long as the clip lasts: nothing on it runs on a clock or follows the beat. */
function still(c: Clip): boolean {
  if (c.type !== 'text' && c.type !== 'shape' && c.type !== 'image' && c.type !== 'color') return false;
  if (Object.values(c.keyframes).some((k) => k && k.length > 0) || c.fadeIn > 0 || c.fadeOut > 0) return false;
  if (c.animIn.type !== 'none' || c.animOut.type !== 'none' || c.transition.type !== 'none') return false;
  if (c.animLoop && c.animLoop.type && c.animLoop.type !== 'none') return false;
  return !c.effects.some((e) => e.enabled);
}

/** A new track of `src`'s kind that mixes and shows like it (inside a recipe: returns the draft). */
function addTwin(p: Project, src: Track): Track {
  const tr = makeTrack(src.kind, nextTrackName(p, src.kind));
  tr.hidden = src.hidden;
  tr.muted = src.muted;
  tr.volume = src.volume;
  if (src.solo) tr.solo = true;
  if (src.kind === 'video') p.tracks.splice(p.tracks.map((x) => x.kind).lastIndexOf('video') + 1, 0, tr);
  else p.tracks.push(tr);
  return p.tracks.find((x) => x.id === tr.id)!;
}

/** An empty track can take `src`'s lifted clips when it plays them as `src` would. */
function sameFlags(a: Track, src: Track): boolean {
  return a.muted === src.muted && !!a.solo === !!src.solo && a.volume === src.volume && (a.kind === 'audio' || a.hidden === src.hidden);
}

/** Makes the loop with an overlap of `n` frames (clamped to loopLimits). Changes nothing when it returns ok: false. */
export function applyLoop(p: Project, n: number): LoopResult {
  const problem = loopProblem(p, n);
  if (problem) return problem;
  const fps = p.settings.fps;
  const frame = 1 / fps;
  const lim = loopLimits(p);
  n = clampFrames(n, lim);
  const L = n / fps;
  const T = projectDuration(p);
  // Where the old end starts once everything moved left, and how long the fade takes (it is at full on the last frame).
  const ws = (lim.frames - 2 * n) / fps;
  const ramp = (n - 1) / fps;
  const length = (lim.frames - n) / fps;
  const media = mediaMap(p);
  // Tracks with nothing on them can take the lifted clips (decided before anything moves).
  const empty = new Set(p.tracks.filter((tr) => tr.clips.length === 0 && !tr.locked).map((tr) => tr.id));

  // A fade from black at the very start or to black at the very end would itself be a seam.
  for (const tr of p.tracks) {
    for (const c of tr.clips) {
      if (c.start <= TOL) c.fadeIn = 0;
      if (Math.abs(clipEnd(c) - T) <= 0.5 * frame) c.fadeOut = 0;
    }
  }

  // Cut what crosses L with the editor's own split: speed curves, keyframes and linked partners follow.
  const cut = new Map<string, string>();
  for (const tr of p.tracks) {
    for (const c of [...tr.clips]) {
      if (cut.has(c.id) || c.start >= L - TOL || clipEnd(c) <= L + TOL) continue;
      for (const [from, right] of splitLinked(p, c.id, L, TOL, true)) cut.set(from, right);
    }
  }

  // A still element that is on screen from the first frame to the last (a logo, a caption, a frame) would be drawn
  // twice in the overlap, with the fading start between its two copies, and dip to about 75 %. Its start piece
  // stays at full opacity instead and its end piece stops where the overlap begins, so it is drawn once, above the
  // dissolving footage. From the top track down, and only while nothing of the end is left on a track above it:
  // the start piece would cover that.
  const steady = new Set<string>();
  const stops: Clip[] = [];
  const endFrom = (lim.frames - n) / fps;
  let clear = true;
  for (const tr of [...p.tracks].reverse()) {
    if (tr.kind !== 'video' || !clear) continue;
    const head = tr.clips.find((c) => c.start <= TOL && cut.has(c.id));
    const rest = head && tr.clips.find((c) => c.id === cut.get(head.id));
    const held = head && rest && still(head) && still(rest) && Math.abs(clipEnd(rest) - T) <= 0.5 * frame ? rest : null;
    if (head && held) {
      steady.add(head.id);
      stops.push(held);
    }
    // What shows the end in the overlap, in the times before the move.
    clear = !tr.clips.some((c) => c.id !== held?.id && c.start >= L - TOL && clipEnd(c) > endFrom + TOL);
  }

  // Lift [0, L) out and move the rest left by L. A start on a frame moves in whole frames and stays on one bit for
  // bit: the export draws frame k at exactly k / fps, and a start worked out in seconds can land an ulp past it.
  const lifted = new Map<string, Clip[]>();
  for (const tr of p.tracks) {
    const out = tr.clips.filter((c) => c.start < L - TOL);
    if (out.length) {
      lifted.set(tr.id, out);
      tr.clips = tr.clips.filter((c) => c.start >= L - TOL);
    }
    for (const c of tr.clips) {
      const k = frameOf(c.start, fps);
      c.start = Math.max(0, k === null ? c.start - L : (k - n) / fps);
    }
  }
  for (const c of stops) c.duration = ws - c.start;

  const liftedIds: string[] = [];
  const twinIds: string[] = [];
  const place = (twin: Track, clips: Clip[]) => {
    twinIds.push(twin.id);
    for (const c of clips) {
      const s = c.start;
      const k = frameOf(s, fps);
      c.start = k === null ? ws + s : (lim.frames - 2 * n + k) / fps;
      // The fade runs on the overlap's clock: a clip that starts inside it goes on from where the ramp is. The
      // picture's starts one frame before the overlap, so its n frames show 1/n ... 1 and none is the end alone
      // (a layer at 0 is not drawn); the sound's starts from silence.
      if (c.type !== 'audio' && !steady.has(c.id)) scaleEnvelope(c, 'opacity', -s - frame, ramp - s, 0, 1, frame);
      if (clipHasAudio(c, media)) scaleEnvelope(c, 'volume', -s, ramp - s, 0, 1, frame);
      twin.clips.push(c);
      liftedIds.push(c.id);
    }
    sortClips(twin);
  };

  // Video twins keep the bottom-up order above everything that shows the end: empty tracks at the top of the stack,
  // then new tracks above them. Audio twins: any empty track that mixes the same, else a new one.
  const video = p.tracks.filter((tr) => tr.kind === 'video');
  let top = video.length;
  while (top > 0 && empty.has(video[top - 1].id)) top--;
  const spareVideo = video.slice(top);
  let next = 0;
  let fresh = false;
  for (const src of video) {
    const clips = lifted.get(src.id);
    if (!clips) continue;
    let twin: Track | undefined;
    if (!fresh) {
      while (next < spareVideo.length && !sameFlags(spareVideo[next], src)) next++;
      twin = spareVideo[next++];
    }
    if (!twin) {
      twin = addTwin(p, src);
      fresh = true;
    }
    place(twin, clips);
  }
  const audio = p.tracks.filter((tr) => tr.kind === 'audio');
  const used = new Set<string>();
  for (const src of audio) {
    const clips = lifted.get(src.id);
    if (!clips) continue;
    let twin = audio.find((tr) => empty.has(tr.id) && !used.has(tr.id) && sameFlags(tr, src));
    if (twin) used.add(twin.id);
    else twin = addTwin(p, src);
    place(twin, clips);
  }

  // No clip may reach past the time of the frame it ends on (see endOnFrame).
  for (const tr of p.tracks) for (const c of tr.clips) endOnFrame(c, fps);

  // The old end's sound fades out while the start's fades in.
  const liftedSet = new Set(liftedIds);
  for (const tr of p.tracks) {
    for (const c of tr.clips) {
      if (liftedSet.has(c.id) || clipEnd(c) <= ws + TOL || !clipHasAudio(c, media)) continue;
      scaleEnvelope(c, 'volume', ws - c.start, ws + ramp - c.start, 1, 0, frame);
    }
  }

  // Markers go with what they mark; in/out marks move left and stay inside the new length.
  for (const m of p.markers) m.time = m.time < L - TOL ? m.time + ws : Math.max(0, m.time - L);
  p.markers.sort((x, y) => x.time - y.time);
  const moveMark = (v: number) => Math.min(length, Math.max(0, v - L));
  if (p.markIn != null) p.markIn = moveMark(p.markIn);
  if (p.markOut != null) p.markOut = moveMark(p.markOut);
  if (p.markIn != null && p.markOut != null && p.markOut <= p.markIn + TOL) {
    p.markIn = null;
    p.markOut = null;
  }
  return { ok: true, overlap: L, length, lifted: liftedIds, twins: [...new Set(twinIds)] };
}
