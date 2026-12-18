// Pure editing operations. They mutate the objects they receive and are meant
// to run inside immer recipes.
import { current, isDraft } from 'immer';
import { clipEnd, findClip, isTimeBased, maxClipDuration, sortClips, uid } from './project';
import { shiftKeyframes } from './keyframes';
import { dropHead, hasCurve, headRoom, retimeCurve, smoothOf } from './speed';
import { EPS } from './time';
import type { Clip, MediaAsset, Project, Track } from './types';
import { usableLength } from '../../shared/smoothCopy';

export function cloneClip(c: Clip): Clip {
  // Immer drafts are proxies and cannot be structured-cloned directly.
  const plain = isDraft(c) ? current(c) : c;
  return { ...structuredClone(plain), id: uid() };
}

export function insertClip(track: Track, clip: Clip): void {
  track.clips.push(clip);
  sortClips(track);
}

/** Moves the clip's start edge to `newStart`, keeping its end fixed. */
export function trimStartTo(clip: Clip, newStart: number): void {
  const shift = newStart - clip.start;
  // A speed curve is cut along with the clip (before the length changes).
  dropHead(clip, shift);
  clip.start = newStart;
  clip.duration -= shift;
  shiftKeyframes(clip, -shift);
}

export function trimEndTo(clip: Clip, newEnd: number): void {
  const duration = newEnd - clip.start;
  if (hasCurve(clip) && clip.duration > 0) retimeCurve(clip, 0, duration / clip.duration);
  clip.duration = duration;
}

/**
 * Overwrite-edit: frees [start, end) on a track by trimming, splitting or
 * removing clips that overlap it. Clips listed in `exclude` are left alone.
 */
export function clearRange(track: Track, start: number, end: number, exclude: Set<string> = new Set()): void {
  if (end - start <= EPS) return;
  const result: Clip[] = [];
  for (const c of track.clips) {
    const cEnd = clipEnd(c);
    if (exclude.has(c.id) || cEnd <= start + EPS || c.start >= end - EPS) {
      result.push(c);
      continue;
    }
    const coversLeft = c.start < start - EPS;
    const coversRight = cEnd > end + EPS;
    if (coversLeft && coversRight) {
      const right = cloneClip(c);
      trimEndTo(c, start);
      c.animOut = { ...c.animOut, type: 'none' };
      c.fadeOut = 0;
      trimStartTo(right, end);
      right.animIn = { ...right.animIn, type: 'none' };
      right.transition = { ...right.transition, type: 'none' };
      right.fadeIn = 0;
      result.push(c, right);
    } else if (coversLeft) {
      trimEndTo(c, start);
      result.push(c);
    } else if (coversRight) {
      trimStartTo(c, end);
      result.push(c);
    }
    // fully covered clips are dropped
  }
  track.clips = result;
  sortClips(track);
}

/** Places a clip on a track, overwriting whatever was underneath. */
export function placeClip(track: Track, clip: Clip): void {
  clearRange(track, clip.start, clipEnd(clip), new Set([clip.id]));
  insertClip(track, clip);
}

/** Splits a clip at timeline time t. Returns the id of the right half. */
export function splitClip(track: Track, clipId: string, t: number, minLen: number): string | null {
  const clip = track.clips.find((c) => c.id === clipId);
  if (!clip) return null;
  if (t <= clip.start + minLen - EPS || t >= clipEnd(clip) - minLen + EPS) return null;
  const right = cloneClip(clip);
  trimEndTo(clip, t);
  clip.animOut = { ...clip.animOut, type: 'none' };
  clip.fadeOut = 0;
  trimStartTo(right, t);
  right.animIn = { ...right.animIn, type: 'none' };
  right.transition = { ...right.transition, type: 'none' };
  right.fadeIn = 0;
  insertClip(track, right);
  return right.id;
}

export function removeClips(p: Project, ids: Set<string>): void {
  for (const t of p.tracks) t.clips = t.clips.filter((c) => !ids.has(c.id));
}

/** Deletes clips and closes the gaps they leave on their own tracks. */
export function rippleDelete(p: Project, ids: Set<string>): void {
  for (const track of p.tracks) {
    const removed = track.clips.filter((c) => ids.has(c.id)).sort((a, b) => b.start - a.start);
    if (removed.length === 0) continue;
    track.clips = track.clips.filter((c) => !ids.has(c.id));
    for (const r of removed) {
      for (const c of track.clips) {
        if (c.start >= clipEnd(r) - EPS) c.start = Math.max(0, c.start - r.duration);
      }
    }
    sortClips(track);
  }
}

/** Removes empty space between clips on a track, keeping their order. */
export function closeGaps(track: Track): void {
  sortClips(track);
  let cursor = 0;
  for (const c of track.clips) {
    c.start = cursor;
    cursor = clipEnd(c);
  }
}

/** Shifts every clip starting at/after `from` on the track by dt. */
export function shiftClipsAfter(track: Track, from: number, dt: number, except: string): void {
  for (const c of track.clips) {
    if (c.id !== except && c.start >= from - EPS) c.start = Math.max(0, c.start + dt);
  }
  sortClips(track);
}

/**
 * How much of its file a clip may play, in the file's seconds: the file's duration, except for a smoothed
 * clip (smooth slow motion: its copy has k frames for each frame of a range of its source), which may
 * play k × the range its copy's name records (shared/smoothCopy.ts usableLength). The copy is shorter
 * than that: a clip that played the range to its end was then cut by the copy at the next speed change
 * while its linked sound was not, and the pair came apart (AC2-speed#1). The missing tail holds the
 * copy's last frame, as the end of any file does in the preview and the export: the source's last frame
 * (with the blend into it) is the one the copy cannot show, and past the picture of its source the clip
 * held that picture's last frame before as well. A plain clip of the copy (one dragged from the media
 * bin) plays it as the file it is. Used for the limits of edits (speed, speed curve, trims, the timeline
 * drag tools); playback and export read the file as before.
 */
export function usableDuration(m: Pick<MediaAsset, 'path' | 'duration'>, clip: Pick<Clip, 'smoothFactor'>): number {
  return smoothOf(clip) > 1 ? usableLength(m.path, m.duration) : m.duration;
}

/** `media` with the length usableDuration gives `clip`, for the limits that read media.duration. */
export function usableMedia(media: MediaAsset | undefined, clip: Pick<Clip, 'smoothFactor'>): MediaAsset | undefined {
  return media && media.duration > 0 ? { ...media, duration: usableDuration(media, clip) } : media;
}

/** Changes playback speed, keeping the same source range and rippling the track. */
export function setClipSpeed(p: Project, clipId: string, speed: number, media: MediaAsset | undefined): void {
  const found = findClip(p, clipId);
  if (!found) return;
  const { clip, track } = found;
  const oldEnd = clipEnd(clip);
  const oldLen = oldEnd - clip.start;
  const sourceLen = clip.duration * clip.speed;
  clip.speed = speed;
  let duration = sourceLen / speed;
  // Length × mean speed is the source a clip plays, with or without a curve (the curve
  // stretches with the clip), so the file bounds the new length directly. Not
  // maxClipDuration: its curve branch reads clip.duration, still the old length here.
  const max = isTimeBased(clip) && media && media.duration > 0 ? Math.max(0, (usableDuration(media, clip) - clip.in) / speed) : Infinity;
  if (duration > max) duration = max;
  // Keyframes keep their place in the clip; a clip of no length has none to keep (0/0 gave NaN).
  if (oldLen > 0) {
    const ratio = duration / oldLen;
    for (const prop of Object.keys(clip.keyframes) as (keyof Clip['keyframes'])[]) {
      for (const k of clip.keyframes[prop] ?? []) k.t *= ratio;
    }
  }
  clip.duration = duration;
  shiftClipsAfter(track, oldEnd, clipEnd(clip) - oldEnd, clip.id);
}

// ---------------------------------------------------------------------------
// Advanced trims. All of these mutate drafts and leave the track sorted.

/** Ripple trim of the tail: later clips on the track follow the edge. */
export function rippleTrimEnd(track: Track, clipId: string, newEnd: number): void {
  const clip = track.clips.find((c) => c.id === clipId);
  if (!clip) return;
  const oldEnd = clipEnd(clip);
  const delta = newEnd - oldEnd;
  trimEndTo(clip, newEnd);
  for (const c of track.clips) if (c.id !== clipId && c.start >= oldEnd - EPS) c.start += delta;
  sortClips(track);
}

/**
 * Ripple trim of the head by `delta` seconds of timeline: the clip keeps its
 * position, its content starts later/earlier, and later clips close up.
 */
export function rippleTrimStart(track: Track, clipId: string, delta: number): void {
  const clip = track.clips.find((c) => c.id === clipId);
  if (!clip) return;
  const oldEnd = clipEnd(clip);
  dropHead(clip, delta);
  clip.duration -= delta;
  shiftKeyframes(clip, -delta);
  for (const c of track.clips) if (c.id !== clipId && c.start >= oldEnd - EPS) c.start -= delta;
  sortClips(track);
}

/** Rolling edit: moves the cut between two adjacent clips. */
export function rollEdit(track: Track, leftId: string, rightId: string, cut: number): void {
  const left = track.clips.find((c) => c.id === leftId);
  const right = track.clips.find((c) => c.id === rightId);
  if (!left || !right) return;
  trimEndTo(left, cut);
  trimStartTo(right, cut);
  sortClips(track);
}

/**
 * Slip: shows a different part of the source without moving the clip. A clip that already asks for
 * more than its file has is not pulled back by a slip towards the end (it was pulled back by the
 * overhang on a mere click).
 */
export function slipClip(clip: Clip, sourceDelta: number, media: MediaAsset | undefined): void {
  const max = media && media.duration > 0 ? Math.max(0, usableDuration(media, clip) - clip.duration * clip.speed) : Infinity;
  clip.in = Math.min(Math.max(max, clip.in), Math.max(0, clip.in + sourceDelta));
}

/** Slide: moves a clip between its neighbours, which give up or take the difference. */
export function slideClip(track: Track, clipId: string, newStart: number, prevId: string | null, nextId: string | null): void {
  const clip = track.clips.find((c) => c.id === clipId);
  if (!clip) return;
  const prev = prevId ? track.clips.find((c) => c.id === prevId) : undefined;
  const next = nextId ? track.clips.find((c) => c.id === nextId) : undefined;
  clip.start = newStart;
  if (prev) trimEndTo(prev, newStart);
  if (next) trimStartTo(next, newStart + clip.duration);
  sortClips(track);
}

/** Insert edit: opens a gap of `duration` at `time` on a track. */
export function openGap(track: Track, time: number, duration: number): void {
  for (const c of track.clips) {
    if (c.start >= time - EPS) c.start += duration;
  }
  sortClips(track);
}

/** Extent a clip edge can be trimmed to, given neighbours and source length. */
export function trimBounds(
  track: Track,
  clip: Clip,
  media: MediaAsset | undefined,
  minLen: number,
): { minStart: number; maxEnd: number; maxStartForMin: number; minEndForMin: number } {
  let prevEnd = 0;
  let nextStart = Infinity;
  for (const c of track.clips) {
    if (c.id === clip.id) continue;
    if (clipEnd(c) <= clip.start + EPS) prevEnd = Math.max(prevEnd, clipEnd(c));
    if (c.start >= clipEnd(clip) - EPS) nextStart = Math.min(nextStart, c.start);
  }
  let minStart = prevEnd;
  let maxEnd = nextStart;
  if (isTimeBased(clip) && media && media.duration > 0) {
    minStart = Math.max(minStart, clip.start - headRoom(clip));
    maxEnd = Math.min(maxEnd, clip.start + maxClipDuration(clip, usableMedia(media, clip)));
  }
  return {
    minStart: Math.max(0, minStart),
    maxEnd,
    maxStartForMin: clipEnd(clip) - minLen,
    minEndForMin: clip.start + minLen,
  };
}
