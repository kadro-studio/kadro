// Speed curves of clips: applying a ramp shape, editing the curve point by
// point, and velocity on the beat. A clip with a curve stays one clip; its
// linked sound (or picture) gets the same curve, except where one of the two is
// a beat sound and their curves differ (velocity leaves the beat sound at its
// pace): then each keeps its own.
import type { Draft } from 'immer';
import { rampPoints, velocityCurve, velocityShape, type RampPreset, type VelocityStyle } from '../core/dynamic';
import { shiftClipsAfter, usableDuration } from '../core/edit';
import { partnersOf, speedRatio } from '../core/links';
import { clipEnd, findClip, isTimeBased, mediaMap } from '../core/project';
import { carriesSound, givesTimelineBeat, MAX_ANALYSIS, pastAnalysisAt, timelineBeats } from '../core/rhythm';
import { cleanCurve, curveMean, fitCurve, hasCurve, MAX_CURVE_POINTS, MAX_SPEED, MIN_SPEED, shownSpeed, smoothOf, speedRange, startIndex } from '../core/speed';
import { clamp, snapToFrame } from '../core/time';
import type { Clip, MediaAsset, Project, SpeedPoint, Track } from '../core/types';
import { t } from '../i18n';
import { detachAudio } from './actions';
import { ensureBeats } from './beats';
import { commitPreview, previewEdit, select, toast, useEditor } from './editor';

const st = () => useEditor.getState();

/** A speed as messages write it: 0.1×, 0.25×, 3.5×, 16× (two significant digits below 0.1×). */
function speedText(v: number): string {
  return `${v < 0.1 ? +v.toPrecision(2) : +v.toFixed(2)}×`;
}

/**
 * The speed in the middle of min..max on a log scale, where a curve has the most
 * room on both sides: a power of two (1×, 0.5×, 0.25×: speed buttons) when one
 * lies well inside the range, else the exact middle.
 */
function middleSpeed(min: number, max: number): number {
  const mid = Math.sqrt(min * max);
  const two = Math.pow(2, Math.round(Math.log2(mid)));
  return two > min * 1.25 && two < max / 1.25 ? two : mid;
}

/**
 * Says that the clip's speed leaves the curve no room: keeping its length and
 * content would need speeds beyond what the clip, and the partners curved with
 * it, can play. `g` is that range in this clip's stored speeds (speedGroup); the
 * message names it as the viewer sees it (a smoothed clip's copy runs k times
 * faster, so it tops out at 16/k×) and advises the speed in its middle.
 */
function sayNoRoom(clip: Clip, g: { lo: number; hi: number }): void {
  const k = smoothOf(clip);
  const min = g.lo / k;
  const max = g.hi / k;
  toast(t('speed.noRoom', { speed: speedText(shownSpeed(clip)), min: speedText(min), max: speedText(max), mid: speedText(middleSpeed(min, max)) }), 'error');
}

/** The clip's speed along its length as real speeds (1 = normal): its curve, or a flat line. */
export function absoluteCurve(c: Pick<Clip, 'speed' | 'speedCurve'>): SpeedPoint[] {
  const pts = c.speedCurve;
  if (!pts || pts.length < 2) return [
    { x: 0, v: c.speed },
    { x: 1, v: c.speed },
  ];
  const k = c.speed / (curveMean(pts) || 1);
  return pts.map((p) => ({ x: p.x, v: p.v * k }));
}

/** Linked clips with sound or picture over the same stretch as this one (start and end within half a frame), on unlocked tracks. */
function sameStretch(base: Project, clip: Clip): { clip: Clip; track: Track }[] {
  const tol = 0.5 / base.settings.fps;
  return partnersOf(base, clip).filter((x) => isTimeBased(x.clip) && !x.track.locked && Math.abs(x.clip.start - clip.start) < tol && Math.abs(clipEnd(x.clip) - clipEnd(clip)) < tol);
}

/** Both play without a curve, or with the same one (as one linked edit leaves them). */
function shareCurve(a: Clip, b: Clip): boolean {
  if (!hasCurve(a) || !hasCurve(b)) return !hasCurve(a) && !hasCurve(b);
  return sameCurve(a.speedCurve, b.speedCurve!);
}

/**
 * A clip whose sound gives the beat (givesTimelineBeat: its beats are in all the
 * music; a weak grid left out next to steady music is not, so such a sound, most
 * likely a voice, goes along with its picture as a sound without a beat does), or
 * gave it until the user removed the beat of its file ('Remove the beat' leaves
 * beatsOff): bursts laid on its beats are still where they were.
 */
function isBeatSound(p: Project, c: Clip, media: Map<string, MediaAsset>): boolean {
  return givesTimelineBeat(p, c, media) || (!!c.mediaId && carriesSound(c) && !!media.get(c.mediaId)?.beatsOff);
}

/**
 * Linked clips over the same stretch whose curve differs from this clip's, where
 * one of the two is a beat sound (isBeatSound): velocity on the beat left the
 * sound at its pace so that its beats stay where the picture's bursts land, or the
 * user gave one of them a curve of its own. Each keeps its own: a curve edit, a
 * ready shape or Flat on either clip leaves the other as it is (setSpeedCurve's
 * default keepPace; with keep length off it only follows the new length). A pair
 * that shares its curve (both plain, or curved by one linked edit) goes on
 * changing together, and so does a partner when neither gives the beat; with
 * linking off no partner goes along anyway (undefined).
 */
export function keptPace(base: Project, clip: Clip, linking: boolean): Set<string> | undefined {
  if (!linking) return undefined;
  const media = mediaMap(base);
  const beat = isBeatSound(base, clip, media);
  const ids = sameStretch(base, clip)
    .filter((x) => !shareCurve(x.clip, clip) && (beat || isBeatSound(base, x.clip, media)))
    .map((x) => x.clip.id);
  return ids.length ? new Set(ids) : undefined;
}

/**
 * The mean speeds at which a clip that keeps the shape of its curve plays every
 * moment within MIN_SPEED..MAX_SPEED (for a plain clip, those limits). A curve
 * that swings wider than the limits allow (a hand-made file) gets the limits of
 * its mean.
 */
function meanRange(c: Clip): { lo: number; hi: number } {
  const r = speedRange(c);
  const lo = (MIN_SPEED * c.speed) / r.min;
  const hi = (MAX_SPEED * c.speed) / r.max;
  return lo > 0 && lo <= hi ? { lo, hi } : { lo: MIN_SPEED, hi: MAX_SPEED };
}

/**
 * The clips that change speed with this one (it, and its linked sound or
 * picture over the same stretch when linking is on), each one's speed relative
 * to it, and the range of this clip's own speeds that keeps every member within
 * MIN_SPEED..MAX_SPEED (`meanLo`: the lowest mean, a quarter of `lo`, as for a curve).
 * Partners listed in `keepPace` keep their own pace and are left out.
 */
export function speedGroup(base: Project, f: { clip: Clip; track: Track }, linking: boolean, keepPace?: ReadonlySet<string>) {
  const clip = f.clip;
  const tol = 0.5 / base.settings.fps;
  const linked = linking ? sameStretch(base, clip) : [];
  const group = [f, ...linked.filter((x) => !keepPace?.has(x.clip.id))];
  const ratio = new Map(group.map((g) => [g.clip.id, speedRatio(clip, g.clip, tol)]));
  const inv = [...ratio.values()].map((r) => 1 / r);
  let lo = MIN_SPEED * Math.max(...inv);
  let hi = MAX_SPEED * Math.min(...inv);
  // Members more than 160 times apart: this clip's own limits.
  if (lo > hi) {
    lo = MIN_SPEED;
    hi = MAX_SPEED;
  }
  return { group, ratio, lo, hi, meanLo: lo / 4 };
}

/**
 * Gives a clip a speed curve (`points` are real speeds; null or a flat line
 * removes the curve but keeps the mean speed).
 *
 * `keepLength` off: the clip plays the same part of its source as before, so
 * its length changes and later clips on its track follow, as when the speed
 * slider moves; the length is whole frames, rounded to the side where every
 * moment stays within 0.1×–16×. `keepLength` on: the clip keeps its place and
 * length, and more or less of the source fits into it.
 *
 * The linked sound or picture over the same stretch gets the same curve, length
 * and speed (a smoothed picture's sound keeps its speed ratio: the picture plays
 * a copy with more frames than its sound's file). An edit that changes nothing
 * records nothing, and when the mean does not change the clips keep their exact
 * length and speed.
 *
 * `final` false is a live preview during a drag; true records one undo step.
 * `mute` also silences the clip's sound, in the same step.
 *
 * `keepPace`: ids of linked clips over the same stretch that keep their pace
 * whatever the curve (the sound whose beat the curve follows: curved, its beats
 * would move away from the bursts). Left out, it is keptPace(): a beat sound that
 * velocity left at its pace stays so, and a pair of which one gives the beat
 * keeps two different curves apart. Their curves are never changed; when the
 * clip's length changes (keep length off) they take the new length, each with
 * the shape of its own curve (none: a steady speed) and the mean that plays the
 * same part of its file, so the pair stays together and the beats keep their
 * place in the clip, under its bursts. The clip's mean is limited so that their
 * moments stay within 0.1×–16× too. `mute` silences them as well, linking on or off.
 */
export function setSpeedCurve(clipId: string, points: SpeedPoint[] | null, keepLength: boolean, final = true, mute = false, keepPace?: ReadonlySet<string>): boolean {
  const s = st();
  const base = s.txBase ?? s.project;
  const f = findClip(base, clipId);
  if (!f || f.track.locked || !isTimeBased(f.clip)) return false;
  const clip = f.clip;
  const fps = base.settings.fps;
  const pace = keepPace ?? keptPace(base, clip, s.linking);
  const { group, ratio, lo, hi, meanLo } = speedGroup(base, f, s.linking, pace);
  // The clips that keep their pace, only those over the clip's own stretch (a linked song or the other pieces of an old ramp are left alone).
  const still = pace ? sameStretch(base, clip).filter((x) => pace.has(x.clip.id)) : [];
  // With linking on they follow a change of the clip's length, each within the mean speeds its own curve allows.
  const follow = s.linking ? still.map((x) => ({ ...x, ...meanRange(x.clip) })) : [];
  const abs = points && points.length >= 2 ? [...points].sort((a, b) => a.x - b.x).map((p) => ({ x: clamp(p.x, 0, 1), v: clamp(p.v, lo, hi) })) : null;
  let curve = abs ? cleanCurve(abs) : undefined;
  // A flat line: its level is the new speed (read where it starts: an earlier point at x = 0 plays at no moment).
  const mean = abs ? (curve ? curveMean(withEnds(abs)) : abs[startIndex(abs)].v) : clip.speed;
  // A click, a drag back to where it began, the same curve again: the pace stays, and so do length and speed.
  const samePace = Math.abs(mean - clip.speed) <= 1e-9 * clip.speed;
  const used = clip.duration * clip.speed;
  let duration = clip.duration;
  let speed = samePace ? clip.speed : clamp(mean, meanLo, hi);
  if (keepLength) {
    // No member may ask for more source than its file has (each in its own seconds; a smooth copy's
    // usable length: see usableDuration, AC2-speed#1).
    const media = mediaMap(base);
    for (const g of group) {
      const m = g.clip.mediaId ? media.get(g.clip.mediaId) : undefined;
      if (!(m && m.duration > 0)) continue;
      const cap = Math.max(0.01, (usableDuration(m, g.clip) - g.clip.in) / duration) / ratio.get(g.clip.id)!;
      // At the same pace only a real overrun counts, not rounding.
      if (!samePace || cap < speed * (1 - 1e-9)) speed = Math.min(speed, cap);
    }
  } else if (!samePace) {
    // A clip that follows the new length at its own pace must stay within 0.1×–16× too, at every moment of its own curve.
    let fLo = meanLo;
    let fHi = hi;
    for (const g of follow) {
      // Its new mean is q times the clip's: it plays the same part of its file in the same time.
      const q = (g.clip.duration * g.clip.speed) / used;
      if (!(q > 0 && Number.isFinite(q))) continue;
      fLo = Math.max(fLo, g.lo / q);
      fHi = Math.min(fHi, g.hi / q);
    }
    if (fLo <= fHi) speed = clamp(speed, fLo, fHi);
    // Whole frames, two at least. A length rounded to a frame moves the mean a little, and every moment with it: past a
    // limit, the length goes to the frame on the other side, where the curve's slowest and fastest moments (and the
    // means of the clips that follow) stay within it. A clip too short for that keeps two frames, and its curve is
    // evened out until it fits.
    const r = curve ? speedRange({ duration: 1, speed: 1, speedCurve: curve }) : { min: 1, max: 1 };
    const aLo = Math.max(lo / r.min, fLo <= fHi ? fLo : 0);
    const aHi = Math.min(hi / r.max, fLo <= fHi ? fHi : Infinity);
    duration = Math.max(2 / fps, snapToFrame(used / speed, fps));
    if (aLo <= aHi && used / duration > aHi * (1 + 1e-12)) duration = Math.ceil((used / aHi) * fps) / fps;
    else if (aLo <= aHi && used / duration < aLo * (1 - 1e-12)) duration = Math.max(2 / fps, Math.floor((used / aLo) * fps) / fps);
    speed = used / duration;
    if (curve && (speed * r.min < lo * (1 - 1e-9) || speed * r.max > hi * (1 + 1e-9))) curve = fitCurve(curve, speed, lo, hi) ?? curve;
  }
  const keep = samePace && speed === clip.speed;
  // Only a real change of the clip's length moves the clips that keep their pace.
  const resized = !keep && Math.abs(duration - clip.duration) > 1e-9;
  const recipe = (d: Draft<Project>) => {
    for (const g of group) {
      const tr = d.tracks.find((x) => x.id === g.track.id);
      const c = tr?.clips.find((x) => x.id === g.clip.id);
      if (!tr || !c) continue;
      const oldEnd = clipEnd(c);
      if (!keep) {
        stretch(c, duration);
        const r = ratio.get(g.clip.id) ?? 1;
        c.speed = r === 1 ? speed : speed * r;
      }
      // Each member is compared with its own curve; an equal one is left as it is, so nothing is recorded.
      if (!curve) delete c.speedCurve;
      else if (!sameCurve(g.clip.speedCurve, curve)) c.speedCurve = curve;
      if (mute && (c.type === 'audio' || (c.type === 'video' && !c.detached))) c.muted = true;
      if (Math.abs(clipEnd(c) - oldEnd) > 1e-9) shiftClipsAfter(tr, oldEnd, clipEnd(c) - oldEnd, c.id);
    }
    // A clip that keeps its pace keeps its curve (or none); it takes the clip's new length and the mean that plays the same part of its file.
    if (resized) {
      for (const g of follow) {
        const tr = d.tracks.find((x) => x.id === g.track.id);
        const c = tr?.clips.find((x) => x.id === g.clip.id);
        if (!tr || !c || !(c.duration > 0)) continue;
        const oldEnd = clipEnd(c);
        const usedHere = c.duration * c.speed;
        stretch(c, duration);
        c.speed = clamp(usedHere / duration, g.lo, g.hi);
        if (Math.abs(clipEnd(c) - oldEnd) > 1e-9) shiftClipsAfter(tr, oldEnd, clipEnd(c) - oldEnd, c.id);
      }
    }
    if (mute) {
      for (const g of still) {
        const c = d.tracks.find((x) => x.id === g.track.id)?.clips.find((x) => x.id === g.clip.id);
        if (c && (c.type === 'audio' || (c.type === 'video' && !c.detached))) c.muted = true;
      }
    }
  };
  if (final) commitPreview(recipe);
  else previewEdit(recipe);
  return true;
}

/** Gives a clip a new length: its keyframes keep their place within it and its fades fit, as when the speed slider moves. */
function stretch(c: Draft<Clip>, duration: number): void {
  if (Math.abs(duration - c.duration) > 1e-9 && c.duration > 0) {
    const ratioLen = duration / c.duration;
    for (const prop of Object.keys(c.keyframes) as (keyof Clip['keyframes'])[]) for (const k of c.keyframes[prop] ?? []) k.t *= ratioLen;
    c.fadeIn = Math.min(c.fadeIn, duration);
    c.fadeOut = Math.min(c.fadeOut, duration);
  }
  c.duration = duration;
}

/** Equal up to rounding: a stored curve turned into real speeds (absoluteCurve) and cleaned again differs from it in the last bits. */
function sameCurve(a: SpeedPoint[] | undefined, b: SpeedPoint[]): boolean {
  return !!a && a.length === b.length && a.every((p, i) => Math.abs(p.x - b[i].x) <= 1e-9 && Math.abs(p.v - b[i].v) <= 1e-6 * b[i].v);
}

function withEnds(pts: SpeedPoint[]): SpeedPoint[] {
  const out = [...pts];
  if (out[0].x > 0) out.unshift({ x: 0, v: out[0].v });
  if (out[out.length - 1].x < 1) out.push({ x: 1, v: out[out.length - 1].v });
  return out;
}

/**
 * Gives a video or audio clip one of the ready speed ramps (a sound's curve
 * plays in the preview and the export as a picture's does). With `keepLength` off the
 * ramp's own speeds are used (a slow-motion ramp makes the clip longer); on,
 * only its shape is used and the clip keeps its length. One undo step. With
 * `keepLength` on, a clip whose speed leaves the ramp no room within the speeds
 * it can play is refused with a message, before anything changes (false, no
 * undo step). A linked clip that keeps its own pace (keptPace: the beat sound
 * velocity left at its pace) keeps its curve, or stays plain.
 */
export function applySpeedRamp(clipId: string, preset: RampPreset, strength: number, keepSound: boolean, keepLength = false): boolean {
  const p = st().project;
  const f = findClip(p, clipId);
  if (!f || f.track.locked || !isTimeBased(f.clip)) return false;
  const pace = keptPace(p, f.clip, st().linking);
  let pts = rampPoints(preset, strength);
  if (keepLength) {
    // Every member of the linked group must stay playable (a smoothed picture's sound runs slower).
    const g = speedGroup(p, f, st().linking, pace);
    const fitted = fitCurve(pts, f.clip.speed, g.lo, g.hi);
    if (!fitted) {
      sayNoRoom(f.clip, g);
      return false;
    }
    pts = fitted.map((p) => ({ x: p.x, v: p.v * f.clip.speed }));
  } else {
    // The ramp's speeds are the ones the viewer should see; a smoothed clip's copy runs that many times faster.
    const k = smoothOf(f.clip);
    if (k !== 1) pts = pts.map((p) => ({ x: p.x, v: p.v * k }));
  }
  if (!setSpeedCurve(clipId, pts, keepLength, true, !keepSound, pace)) return false;
  select([clipId, ...(st().linking ? partnersOf(st().project, findClip(st().project, clipId)!.clip).map((x) => x.clip.id) : [])]);
  return true;
}

/** Removes the clip's speed curve; it keeps its mean speed, length and place. */
export function clearSpeedCurve(clipId: string): void {
  setSpeedCurve(clipId, null, true, true);
}

/**
 * Bursts of the curve velocityCurve makes for these beats (clip-local seconds,
 * ascending): one per beat, and `fill`, the bursts it adds at the beats' mean gap
 * where the music does not reach an end of the clip, as velocityCurve fills it.
 * Each burst takes velocityShape(style).length points.
 */
function velocityBursts(beats: number[], duration: number): { beats: number; fill: number } {
  const n = beats.length;
  if (n === 0) return { beats: 0, fill: 0 };
  const gap = n > 1 ? (beats[n - 1] - beats[0]) / (n - 1) : Math.max(0.2, duration / 2);
  const fill = (beats[0] > 0 ? Math.ceil(beats[0] / gap) : 0) + (beats[n - 1] < duration ? Math.ceil((duration - beats[n - 1]) / gap) : 0);
  return { beats: n, fill };
}

/**
 * Velocity on the beat: a speed curve whose bursts land on every `every`-th
 * beat of the music under the clip. The clip keeps its place, its length and
 * the part of the source it shows; only the pace inside it changes. Returns the
 * number of beats used. 0: no beat under the clip; -1: refused, and the user has
 * been told why: the clip's speed leaves the curve no room within the speeds it
 * can play, or the curve would have more than half of MAX_CURVE_POINTS points
 * (too many beats under the clip for one curve, or a clip much longer than the
 * beats under it, filled with bursts where the music has none: no music plays
 * there, or a long file plays past the stretch its beat is found in; a sparser
 * `every` or a shorter clip fits, and once a bar, the sparsest, only a shorter
 * clip, which is all the text then offers; past MAX_CURVE_POINTS it would be thinned and
 * the bursts would leave the beats). Nothing changes in any of these cases.
 *
 * The sound that gives the beat keeps its pace, or its beats would move away
 * from the bursts: a linked sound over the clip's stretch whose beats are in the
 * music (givesTimelineBeat) is not curved, and a video whose own sound gives the
 * beat first has it moved to a linked clip (as 'Detach audio' does, an undo step
 * of its own). Its copy keeps the start, in point and speed, so the beats the
 * curve was made for stay where they are. Later curve edits leave it so
 * (keptPace). `keepSound` off mutes that sound too; linked clips elsewhere (a
 * linked song, other pieces of an old ramp) are left alone. A sound whose weak
 * grid is left out next to steady music gives none of the beats the curve
 * follows: it goes along as a sound without a grid does (curved with the
 * picture, or left alone with linking off).
 */
export async function applyVelocity(clipId: string, style: VelocityStyle, ratio: number, every: number, keepSound = true): Promise<number> {
  if (!(await ensureBeats())) return 0;
  const p = st().project;
  const f = findClip(p, clipId);
  if (!f || f.track.locked || !isTimeBased(f.clip)) return 0;
  const clip = f.clip;
  const n = Math.max(1, Math.round(every));
  const local = timelineBeats(p)
    .filter((b) => b.index % n === 0)
    .map((b) => b.time - clip.start)
    .filter((t) => t > -8 && t < clip.duration + 8);
  const inside = local.filter((t) => t > 1e-3 && t < clip.duration - 1e-3).length;
  if (inside === 0) return 0;
  // Refused before the curve is made: too many bursts for one curve.
  const shape = velocityShape(style).length;
  const bursts = velocityBursts(local, clip.duration);
  if ((bursts.beats + bursts.fill) * shape > MAX_CURVE_POINTS / 2) {
    // The beats under the clip alone would fit, and most bursts fill where the music has no beats: the clip is much longer than they are.
    const longClip = bursts.beats * shape <= MAX_CURVE_POINTS / 2 && bursts.fill > bursts.beats;
    // Music may play there all the same: a long file past the stretch its beat is found in.
    const past = longClip && pastAnalysisAt(p, clip.start, clipEnd(clip));
    // Each text offers only the sparser 'How often' choices that are left: once a bar there is none, only a shorter clip.
    const sparsest = n >= 4;
    const many = sparsest ? 'dyn.velocityTooManyShort' : n >= 2 ? 'dyn.velocityTooManyBar' : 'dyn.velocityTooMany';
    const longText = sparsest ? 'dyn.velocityTooLongShort' : 'dyn.velocityTooLong';
    const pastText = sparsest ? 'dyn.velocityPastAnalysisShort' : 'dyn.velocityPastAnalysis';
    toast(t(past ? pastText : longClip ? longText : many, { min: MAX_ANALYSIS / 60 }), 'error');
    return -1;
  }
  const curve = velocityCurve(style, local, clip.duration, ratio);
  if (!curve) return 0;
  // Linked clips over the clip's stretch whose sound gives the beats the curve follows (whatever the linking setting).
  const beatSound = (q: Project, c: Clip) => {
    const media = mediaMap(q);
    return new Set(sameStretch(q, c).filter((x) => givesTimelineBeat(q, x.clip, media)).map((x) => x.clip.id));
  };
  // Every member of the linked group must stay playable (a smoothed picture's sound runs slower).
  const g = speedGroup(p, f, st().linking, beatSound(p, clip));
  const fitted = fitCurve(curve, clip.speed, g.lo, g.hi);
  if (!fitted) {
    sayNoRoom(clip, g);
    return -1;
  }
  // The beat is the video's own sound: move it to a linked clip first (= clip menu 'Detach audio', its own undo step).
  if (clip.type === 'video' && givesTimelineBeat(p, clip, mediaMap(p))) detachAudio(clipId);
  const q = st().project;
  const h = findClip(q, clipId);
  if (!h) return 0;
  setSpeedCurve(clipId, fitted.map((pt) => ({ x: pt.x, v: pt.v * clip.speed })), true, true, !keepSound, beatSound(q, h.clip));
  return inside;
}
