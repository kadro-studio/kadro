// A tool that replaces the file a clip plays with a processed copy of it (noise reduction, reverse,
// stabilising, smooth slow motion, boomerang, background removal) keeps the user's beat settings
// for that file: the copy takes them over in the same edit as the swap, so one undo restores both.
import type { BeatGrid, Clip, Project } from './types';

/** A clip whose sound can carry the beat, as core/rhythm.ts counts it: an audio clip, or a video playing its own sound. */
function carriesSound(c: Clip): boolean {
  return c.type === 'audio' || (c.type === 'video' && !c.detached);
}

/** True when a clip plays the sound of this media on the timeline. */
function soundPlays(p: Project, mediaId: string): boolean {
  return p.tracks.some((tr) => tr.clips.some((c) => c.mediaId === mediaId && carriesSound(c)));
}

/**
 * Where the moments of the original are in a copy that keeps its timing: moment t of the original
 * is moment t - offset of the copy, which holds the original from `offset` for `length` seconds
 * (no length: to the end of the file). Noise reduction: { offset: 0 }, the whole file. Stabilise:
 * the stretch it was asked for, handles included. Background removal of a video: the clip's stretch.
 * A reversed copy, a smooth one or a boomerang's way back has no such timing (no CopyTiming).
 */
export interface CopyTiming {
  offset: number;
  length?: number;
}

/** The grid moved into the copy: beats outside it dropped, bpm and the weak mark kept. Undefined when no beat is left. */
function gridInCopy(g: BeatGrid, timing: CopyTiming): BeatGrid | undefined {
  const end = timing.length ?? Infinity;
  const times: number[] = [];
  for (const t of g.times) {
    // A moved beat is kept to the millisecond, as shiftGrid keeps one (+ 0 turns -0 into 0).
    const x = timing.offset ? Math.round((t - timing.offset) * 1000) / 1000 + 0 : t;
    if (x >= 0 && x <= end) times.push(x);
  }
  return times.length ? { ...g, times } : undefined;
}

/**
 * Hands the beat settings of media `from` to `to`, a processed copy of it that clips play now.
 * Call it inside the edit that put the copy on the clips, after the swap.
 * - The copy (when it has sound) gets the user's removal of the beat (beatsOff) or, given the copy's
 *   `timing`, the beat grid itself moved into the copy, with the user's corrections and its weak mark.
 *   A copy that has beat settings of its own (made earlier and analysed meanwhile) keeps them.
 *   Without `timing` (a reversed copy) no grid is carried: the beats fall elsewhere there. Kadro finds
 *   the beat of such a copy by itself only when it is an audio file; the sound of a video waits for
 *   "Find the beat", as the sound of any video does.
 * - Effects pinned to `from` (EffectBeat.media) follow the copy once no clip plays the sound of
 *   `from` any more and one plays the copy's (a copy with sound). While a clip still plays `from`
 *   (only part of a song was processed), the pin stays where the user put it.
 */
export function carryBeatSettings(d: Project, from: string, to: string, timing?: CopyTiming): void {
  if (!from || !to || from === to) return;
  const a = d.media.find((m) => m.id === from);
  const b = d.media.find((m) => m.id === to);
  if (!a || !b) return;
  if (b.hasAudio && !b.beats && !b.beatsOff) {
    if (a.beatsOff) b.beatsOff = true;
    // A grid of its own (the original may be a draft, which structuredClone cannot copy).
    else if (timing && a.beats) {
      const grid = gridInCopy(a.beats, timing);
      if (grid) b.beats = grid;
    }
  }
  if (!b.hasAudio || soundPlays(d, from) || !soundPlays(d, to)) return;
  for (const tr of d.tracks) {
    for (const c of tr.clips) {
      for (const e of c.effects) if (e.beat?.media === from) e.beat.media = to;
    }
  }
}

/**
 * Puts media `to` on clip `clipId` (`change` sets the rest: its start in the copy, its name) and hands
 * the copy the beat settings of the media it replaces (`timing`: see CopyTiming). To run inside an
 * edit: one undo step for both.
 */
export function swapClipMedia(d: Project, clipId: string, to: string, change?: (c: Clip) => void, timing?: CopyTiming): void {
  const c = d.tracks.flatMap((tr) => tr.clips).find((x) => x.id === clipId);
  if (!c || !c.mediaId) return;
  const from = c.mediaId;
  c.mediaId = to;
  change?.(c);
  carryBeatSettings(d, from, to, timing);
}

const same = (a: number, b: number) => Math.abs(a - b) <= 1e-9;

/**
 * True while clip `was.id` still plays what it played when a tool read it: the same file, from the
 * same moment, as long and as fast (with `trackId`: also still on that track, at the same start). A
 * tool that asked a question or made a copy meanwhile checks it before it swaps: a copy made for a
 * clip that was cut, trimmed, removed or given another file since would not fit it any more.
 */
export function stillPlays(p: Project, was: Clip, trackId?: string): boolean {
  const tr = p.tracks.find((x) => x.clips.some((c) => c.id === was.id));
  const c = tr?.clips.find((x) => x.id === was.id);
  if (!tr || !c) return false;
  if (trackId !== undefined && (tr.id !== trackId || !same(c.start, was.start))) return false;
  return c.mediaId === was.mediaId && same(c.in, was.in) && same(c.duration, was.duration) && same(c.speed, was.speed);
}
