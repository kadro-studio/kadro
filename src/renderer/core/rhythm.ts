// The beat on the timeline: where the beats of the music (MediaAsset.beats) fall
// once its clips are placed, trimmed and sped up, and what an effect that hits
// on the beat should be doing at a given moment. Pure functions, shared by the
// preview, the export and the timeline.
import { localAtSource } from './speed';
import type { BeatGrid, Clip, EffectBeat, MediaAsset, Project } from './types';

export interface TimelineBeat {
  /** Seconds on the timeline. */
  time: number;
  /** The beat's number in its music file (or the marker's number), so patterns keep their place when a clip is trimmed. */
  index: number;
}

/**
 * A clip whose sound can carry the beat: an audio clip, or a video that plays its own sound.
 * Mute, solo and volume are left out on purpose: a song muted for the export (to add
 * licensed music in the app it goes to, or to hear a voice) keeps driving its effects.
 * An effect that should follow one file only is pinned to it (EffectBeat.media); loops,
 * velocity, snapping and the ticks always follow all the music.
 */
export function carriesSound(c: Clip): boolean {
  return c.type === 'audio' || (c.type === 'video' && !c.detached);
}

/** A clip whose sound puts beats on the timeline: it carries sound and its file has a grid. */
export function givesBeat(c: Clip, media: Map<string, MediaAsset>): boolean {
  return !!c.mediaId && carriesSound(c) && !!media.get(c.mediaId)?.beats?.times.length;
}

/** Beats of one clip on the timeline. */
export function clipBeats(c: Clip, grid: BeatGrid | undefined): TimelineBeat[] {
  const times = grid?.times;
  if (!times || times.length === 0 || !(c.duration > 0)) return [];
  const used = c.duration * c.speed;
  // First beat at or after the clip's in point.
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] < c.in - 1e-6) lo = mid + 1;
    else hi = mid;
  }
  const out: TimelineBeat[] = [];
  for (let i = lo; i < times.length && times[i] < c.in + used - 1e-6; i++) {
    out.push({ time: c.start + localAtSource(c, times[i] - c.in), index: i });
  }
  return out;
}

interface Computed {
  /** All the music's beats, merged (weak grids only while no sound has a steady one). */
  music: TimelineBeat[];
  markers: TimelineBeat[];
  /** Media of the clips that carry sound, with or without a grid. */
  present: Set<string>;
  /** The beats of each file on its own, merged the same way; weak grids too. */
  byMedia: Map<string, TimelineBeat[]>;
  /** True when a clip that carries sound has a grid that is not weak. */
  steady: boolean;
}

const cache = new WeakMap<Project, Computed>();

/** Sorted by time; the same music on two overlapping clips gives each beat once. */
function merged(all: TimelineBeat[]): TimelineBeat[] {
  all.sort((a, b) => a.time - b.time);
  const out: TimelineBeat[] = [];
  for (const b of all) if (out.length === 0 || b.time - out[out.length - 1].time > 0.03) out.push(b);
  return out;
}

/** Grids by media id (those with beats). */
function gridsOf(p: Project): Map<string, BeatGrid> {
  const grids = new Map<string, BeatGrid>();
  for (const m of p.media) if (m.beats && m.beats.times.length) grids.set(m.id, m.beats);
  return grids;
}

/** True when a clip that carries sound has a grid that is not weak. */
function anySteady(p: Project, grids: Map<string, BeatGrid>): boolean {
  for (const tr of p.tracks) {
    for (const c of tr.clips) {
      if (!c.mediaId || !carriesSound(c)) continue;
      const grid = grids.get(c.mediaId);
      if (grid && !grid.weak) return true;
    }
  }
  return false;
}

function compute(p: Project): Computed {
  const grids = gridsOf(p);
  // A weak grid (a voice-over, a sound effect, music the analysis doubts) adds its beats to all
  // the music only while no sound on the timeline has a steady grid: next to steady music it
  // would add stray hits. Projects without weak grids are taken exactly as before.
  const steady = anySteady(p, grids);
  const all: TimelineBeat[] = [];
  const present = new Set<string>();
  const own = new Map<string, TimelineBeat[]>();
  for (const tr of p.tracks) {
    for (const c of tr.clips) {
      if (!c.mediaId || !carriesSound(c)) continue;
      present.add(c.mediaId);
      const grid = grids.get(c.mediaId);
      if (!grid) continue;
      const beats = clipBeats(c, grid);
      // Loops, not push(...beats): spreading a long grid into arguments overflows the stack.
      if (!(steady && grid.weak)) for (const b of beats) all.push(b);
      const list = own.get(c.mediaId);
      if (list) for (const b of beats) list.push(b);
      else own.set(c.mediaId, beats);
    }
  }
  const music = merged(all);
  const byMedia = new Map<string, TimelineBeat[]>();
  for (const [id, list] of own) byMedia.set(id, merged(list));
  const markers = [...p.markers].sort((a, b) => a.time - b.time).map((m, index) => ({ time: m.time, index }));
  return { music, markers, present, byMedia, steady };
}

/** Cached per project object (the project is immutable). */
function computed(p: Project): Computed {
  let hit = cache.get(p);
  if (!hit) cache.set(p, (hit = compute(p)));
  return hit;
}

/** Beats of the music on the timeline, ascending. */
export function timelineBeats(p: Project): TimelineBeat[] {
  return computed(p).music;
}

/** The project's markers as hit times, ascending. */
export function markerBeats(p: Project): TimelineBeat[] {
  return computed(p).markers;
}

/** True when a clip of this media carries sound on the timeline, with or without a beat grid. */
export function soundOnTimeline(p: Project, mediaId: string): boolean {
  return computed(p).present.has(mediaId);
}

/**
 * True when a clip that carries sound has a grid that is not weak (BeatGrid.weak): weak
 * grids then give no beats to all the music, no ticks and no snap points.
 */
export function steadyBeatOn(p: Project): boolean {
  return computed(p).steady;
}

/** True when a file's grid gives beats to all the music (and ticks and snap points): it is not weak, or no sound has a steady grid. */
export function gridCounts(p: Project, grid: BeatGrid | undefined): grid is BeatGrid {
  return !!grid && grid.times.length > 0 && !(grid.weak && computed(p).steady);
}

/**
 * The grid a clip of this media draws its ticks from: the media's own, unless it is a weak
 * grid left out of all the music (gridCounts). The same object, so it can be selected from
 * the store.
 */
export function timelineGrid(p: Project, m: MediaAsset): BeatGrid | undefined {
  return gridCounts(p, m.beats) ? m.beats : undefined;
}

/**
 * A clip whose sound puts its beats into all the music on the timeline (timelineBeats):
 * it gives a beat (givesBeat) and its file's grid counts (gridCounts). The sound of a file
 * whose weak grid is left out next to steady music (most likely a voice or a sound effect)
 * puts none there, as if it had no grid. `media`: the project's media by id.
 */
export function givesTimelineBeat(p: Project, c: Clip, media: Map<string, MediaAsset>): boolean {
  return givesBeat(c, media) && gridCounts(p, media.get(c.mediaId!)!.beats);
}

/**
 * The beats an effect hits on: the project's markers, the music file it is
 * pinned to (none while that file has no grid), or all the music on the
 * timeline. A pin to a file no clip carries the sound of is ignored.
 */
export function followedBeats(p: Project, beat: EffectBeat | undefined): TimelineBeat[] {
  if (beat?.markers) return markerBeats(p);
  const c = computed(p);
  if (beat?.media && c.present.has(beat.media)) return c.byMedia.get(beat.media) ?? [];
  return c.music;
}

/** Closest the beat ticks on a clip get on screen (CSS px) before only every 2nd, 4th or 8th is drawn. */
export const TICK_GAP_PX = 5;

/** Smallest step by beat number (1, 2, 4, 8) that puts a clip's beats >= minPx apart on screen; 0 if even every 8th is closer. */
export function beatStep(beats: TimelineBeat[], pps: number, minPx: number): number {
  const gap = beats.length > 1 ? ((beats[beats.length - 1].time - beats[0].time) / (beats.length - 1)) * pps : 100;
  for (const s of [1, 2, 4, 8]) if (gap * s >= minPx) return s;
  return 0;
}

/** Every how many beats the timeline draws a tick at pps: 1, or 2/4/8 when ticks would come closer than 5/2.5/1.25 px. */
export function tickStep(beats: TimelineBeat[], pps: number): number {
  return beatStep(beats, pps, TICK_GAP_PX) || 8;
}

/**
 * Beat times to snap to, leaving out the clips being moved (their beats move with them).
 * With `zoom`, each clip offers only the beats whose number is a multiple of
 * beatStep(its beats, pps, minPx): all of them while they are at least minPx apart on
 * screen, every 2nd, 4th or 8th when closer, and none when even every 8th is. With
 * minPx >= TICK_GAP_PX the result is always a subset of the ticks drawn (tickStep): both
 * steps are powers of two worked out from the same gap, taken from the clip's beats
 * relative to its start as the ticks take them. Without `zoom`: every beat. A weak grid
 * left out of all the music (gridCounts) gives none, as it draws no ticks. Beats of two
 * clips, or of a clip whose speed curve plays fast, can still come much closer than minPx:
 * beatsApart leaves those out.
 */
export function beatPoints(p: Project, exclude: Set<string>, zoom?: { pps: number; minPx: number }): number[] {
  // Whether weak grids count is decided by the whole timeline, the clips being moved included.
  const steady = computed(p).steady;
  if (!zoom) {
    if (exclude.size === 0) return timelineBeats(p).map((b) => b.time);
    const out: number[] = [];
    for (const tr of p.tracks) {
      for (const c of tr.clips) {
        if (!c.mediaId || exclude.has(c.id) || !carriesSound(c)) continue;
        const grid = p.media.find((m) => m.id === c.mediaId)?.beats;
        if (grid && !(steady && grid.weak)) for (const b of clipBeats(c, grid)) out.push(b.time);
      }
    }
    return out;
  }
  const grids = gridsOf(p);
  const out: number[] = [];
  if (grids.size === 0) return out;
  for (const tr of p.tracks) {
    for (const c of tr.clips) {
      if (!c.mediaId || exclude.has(c.id) || !carriesSound(c)) continue;
      const grid = grids.get(c.mediaId);
      if (!grid || (steady && grid.weak)) continue;
      // Relative to the clip, as the ticks take them (the same gap, so the same step);
      // c.start + such a time is exactly clipBeats(c, grid)'s.
      const beats = clipBeats({ ...c, start: 0 }, grid);
      const step = beatStep(beats, zoom.pps, zoom.minPx);
      // A plain loop, not push(...): spreading a long grid into arguments overflows the stack.
      if (step) for (const b of beats) if (b.index % step === 0) out.push(c.start + b.time);
    }
  }
  return out;
}

/**
 * How much closer than the gap two beats kept by beatsApart may come. The beats the analysis
 * finds are a little uneven: in real music the gap between two beats varies by 2 to 14 % (90 %
 * of them, measured in fix round 2). With the exact gap, a song whose beats are on average just
 * over it apart would lose 15 to 45 % of them at random; with 10 % less it keeps all or nearly
 * all, while beats twice as dense are still thinned.
 */
export const UNEVEN_BEATS = 0.9;

/**
 * `times` in ascending order, leaving out every beat closer than UNEVEN_BEATS * `gap` seconds
 * to the last one kept. beatPoints thins each clip by beat number on the clip's average gap,
 * but beats can still sit much closer on screen: where a speed curve plays the music fast, or
 * where two songs (or one song on two clips) play at once. Kept this far apart, they pull at
 * most 2r / (UNEVEN_BEATS * gap) of the positions with a pull radius r. It only leaves beats
 * out, so the result is a subset of `times` (from beatPoints with a zoom: of the ticks drawn).
 * The first beat of a close group stays.
 */
export function beatsApart(times: number[], gap: number): number[] {
  let sorted: ArrayLike<number> = times;
  for (let i = 1; i < times.length; i++) {
    if (!(times[i] >= times[i - 1])) {
      // A typed array sorts as numbers, and fast: snapping asks on every pointer move of a drag.
      sorted = Float64Array.from(times).sort();
      break;
    }
  }
  const out: number[] = [];
  const min = gap * UNEVEN_BEATS;
  let last = -Infinity;
  for (let i = 0; i < sorted.length; i++) {
    const t = sorted[i];
    if (!(t - last >= min)) continue;
    out.push(t);
    last = t;
  }
  return out;
}

/** True when some music on the timeline has a beat grid. */
export function hasBeats(p: Project): boolean {
  return timelineBeats(p).length > 0;
}

/**
 * The stretch of a file, from its start, that its beat grid is found in (seconds):
 * a whole concert would take minutes to analyse.
 */
export const MAX_ANALYSIS = 20 * 60;

/** True when a clip plays part of a long file after the stretch its beat grid is found in: there it has no beats. */
export function pastAnalysis(c: Clip, m: MediaAsset): boolean {
  return m.duration > MAX_ANALYSIS && c.in + c.duration * c.speed > MAX_ANALYSIS + 1e-3;
}

/**
 * True when a clip whose sound gives the beat plays such a part over [from, to) of
 * the timeline (anywhere by default); `media` looks at the clips of that file only.
 * Only music and sound whose beat was found count: a video's own sound is never
 * analysed on its own, and a file whose beat the user removed gives none anyway.
 */
export function pastAnalysisAt(p: Project, from = -Infinity, to = Infinity, media?: string): boolean {
  for (const tr of p.tracks) {
    for (const c of tr.clips) {
      if (!c.mediaId || !carriesSound(c) || c.start >= to || c.start + c.duration <= from) continue;
      if (media && c.mediaId !== media) continue;
      const m = p.media.find((x) => x.id === c.mediaId);
      if (m && !m.beatsOff && (m.kind === 'audio' || m.beats) && pastAnalysis(c, m)) return true;
    }
  }
  return false;
}

export function patternOf(beat: EffectBeat | undefined): number[] {
  const p = beat?.pattern;
  return Array.isArray(p) && p.length > 0 && p.some((x) => x) ? p : [1];
}

/**
 * How an effect counts the beat, from its parts: a pattern ([1] or none: every
 * beat), the markers, or the one music file it follows (dropped with markers).
 * Undefined is the default: every beat of all the music.
 */
export function makeEffectBeat(pattern: number[] | undefined, markers: boolean, media?: string): EffectBeat | undefined {
  const own = pattern && pattern.length > 1 ? pattern : undefined;
  if (!own && !markers && !media) return undefined;
  return { ...(own ? { pattern: own } : {}), ...(markers ? { markers: true } : media ? { media } : {}) };
}

/** Whether beat number `index` counts under a pattern. */
export function counted(pattern: number[], index: number): boolean {
  const n = pattern.length;
  return !!pattern[((index % n) + n) % n];
}

/** What an effect needs to know about the beat at one moment (the shader's u_beat). */
export interface BeatState {
  /** Seconds since the last counted hit (large before the first one). */
  since: number;
  /** Seconds from that hit to the next counted one. */
  length: number;
  /** Number of the last hit. */
  index: number;
  /** False when there is nothing to hit on: no beat grid and no markers. */
  on: boolean;
}

export const NO_BEAT: BeatState = { since: 1000, length: 0.5, index: 0, on: false };

/**
 * The beat at timeline time t under a pattern. Hits are taken at the nearest
 * frame, the same way cuts snap to beats, so a flash and a cut on one beat land
 * on the same frame.
 *
 * `t` is the moment of the frame being drawn. `outFps` is the rate those frames
 * are drawn at (an export's; 0: the project's own). Drawn at another rate, the hit
 * shows on the first frame at or after its project frame (the frame where a cut on
 * that frame shows), and `since` counts whole frames of that rate from there, so
 * every hit starts in full. `offset` is how far a motion-blur sample lies from its
 * frame, in seconds: the frame decides the hit and the sample only ages it, never
 * reaching back before it or on to the next one. With outFps 0 (or the project's
 * rate) and offset 0 this is exactly the beat at t.
 */
export function beatState(beats: TimelineBeat[], t: number, pattern: number[], fps: number, outFps = 0, offset = 0): BeatState {
  const n = beats.length;
  if (n === 0) return NO_BEAT;
  const snap = (x: number) => Math.round(x * fps) / fps;
  const regrid = outFps > 0 && Math.abs(outFps - fps) > 1e-6;
  // Frames of another rate fall anywhere between project frames: a looser tolerance would
  // show a hit one frame before a cut on the same project frame.
  const tol = regrid ? 1e-6 : 1e-4;
  // Last beat whose frame is at or before t.
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (snap(beats[mid].time) <= t + tol) lo = mid + 1;
    else hi = mid;
  }
  let last = lo - 1;
  for (let k = 0; last >= 0 && k < 256 && !counted(pattern, beats[last].index); k++) last--;
  let next = lo;
  for (let k = 0; next < n && k < 256 && !counted(pattern, beats[next].index); k++) next++;
  const lastOk = last >= 0 && counted(pattern, beats[last].index);
  const nextOk = next < n && counted(pattern, beats[next].index);
  if (!lastOk) return { since: 1000, length: 0.5, index: 0, on: true };
  const at = snap(beats[last].time);
  let length = 0.5;
  if (nextOk) length = Math.max(1 / fps, snap(beats[next].time) - at);
  else {
    // After the last hit: as long as the one before it.
    let prev = last - 1;
    for (let k = 0; prev >= 0 && k < 256 && !counted(pattern, beats[prev].index); k++) prev--;
    if (prev >= 0 && counted(pattern, beats[prev].index)) length = Math.max(1 / fps, at - snap(beats[prev].time));
  }
  let since = t - at;
  // Whole frames of the drawn rate first, then the sample's offset (never rounded), then the floor at 0.
  if (regrid) since = Math.floor((since + tol) * outFps) / outFps;
  if (offset) since += offset;
  return { since: Math.max(0, since), length, index: beats[last].index, on: true };
}

/**
 * The beat state an effect instance sees at timeline time t (the same in the preview
 * and the export). `outFps` and `offset` as in beatState.
 */
export function effectBeat(p: Project, beat: EffectBeat | undefined, t: number, outFps = 0, offset = 0): BeatState {
  return beatState(followedBeats(p, beat), t, patternOf(beat), p.settings.fps, outFps, offset);
}

// ---------------------------------------------------------------------------
// Editing a grid

function tempo(times: number[], fallback: number): number {
  if (times.length < 2) return fallback;
  const gaps: number[] = [];
  for (let i = 1; i < times.length; i++) gaps.push(times[i] - times[i - 1]);
  gaps.sort((a, b) => a - b);
  const cut = Math.floor(gaps.length * 0.1);
  const kept = gaps.slice(cut, gaps.length - cut);
  const typical = kept.reduce((a, b) => a + b, 0) / kept.length;
  return typical > 0 ? Math.round((60 / typical) * 10) / 10 : fallback;
}

/** Most beats a grid keeps: one read from a file with more is thinned, and ×2 stops before it. */
export const MAX_BEATS = 100_000;
/**
 * Closest the beats of a grid get after ×2 (on average) and after a file's grid is
 * thinned, in seconds. The timeline merges beats closer than 0.03 s anyway.
 */
export const MIN_BEAT_GAP = 0.05;

/** True when ×2 keeps the grid within MAX_BEATS beats, at least MIN_BEAT_GAP apart on average. */
export function canDouble(g: BeatGrid): boolean {
  const n = g.times.length;
  if (n < 2) return true;
  return 2 * n - 1 <= MAX_BEATS && (g.times[n - 1] - g.times[0]) / (n - 1) / 2 >= MIN_BEAT_GAP;
}

/** Sorted beat times without those closer than MIN_BEAT_GAP to the last one kept, at most MAX_BEATS. */
export function thinBeats(times: number[]): number[] {
  const out: number[] = [];
  for (const t of times) {
    if (out.length && t - out[out.length - 1] < MIN_BEAT_GAP) continue;
    out.push(t);
    if (out.length === MAX_BEATS) break;
  }
  return out;
}

/** Twice as many beats: one more half-way between each two. */
export function doubleGrid(g: BeatGrid): BeatGrid {
  const times: number[] = [];
  g.times.forEach((t, i) => {
    times.push(t);
    if (i + 1 < g.times.length) times.push((t + g.times[i + 1]) / 2);
  });
  return { bpm: tempo(times, g.bpm * 2), times };
}

/** Every second beat; `odd` keeps the other half. */
export function halveGrid(g: BeatGrid, odd = false): BeatGrid {
  const times = g.times.filter((_, i) => i % 2 === (odd ? 1 : 0));
  return { bpm: tempo(times, g.bpm / 2), times };
}

/** All beats earlier or later by dt seconds. */
export function shiftGrid(g: BeatGrid, dt: number): BeatGrid {
  return { bpm: g.bpm, times: g.times.map((t) => Math.round((t + dt) * 1000) / 1000).filter((t) => t >= 0) };
}

/** A grid from analysed beat times, tidy enough to keep in a project file. */
export function makeGrid(bpm: number, beats: number[]): BeatGrid {
  return { bpm, times: beats.map((t) => Math.round(t * 1000) / 1000) };
}

/** Music on the timeline that could give the beat: audio files (not the sound of videos), the longest clip of each. */
export function musicClips(p: Project, media: Map<string, MediaAsset>): Clip[] {
  const best = new Map<string, Clip>();
  for (const c of p.tracks.flatMap((tr) => tr.clips)) {
    if (c.type !== 'audio' || !c.mediaId) continue;
    const m = media.get(c.mediaId);
    if (!m || m.kind !== 'audio' || !m.path) continue;
    const had = best.get(c.mediaId);
    if (!had || c.duration > had.duration) best.set(c.mediaId, c);
  }
  return [...best.values()];
}

/**
 * Where a tool may take the beat from: the music (`music`, by default musicClips in
 * its order) first, then every other clip whose sound already has a grid (a video's
 * soundtrack whose beat was found by hand), the longest clip of each file. Nothing
 * here is analysed; only musicClips is.
 */
export function beatSourceClips(p: Project, media: Map<string, MediaAsset>, music: Clip[] = musicClips(p, media)): Clip[] {
  const taken = new Set(music.map((c) => c.mediaId));
  const best = new Map<string, Clip>();
  for (const c of p.tracks.flatMap((tr) => tr.clips)) {
    if (taken.has(c.mediaId) || !givesBeat(c, media) || !media.get(c.mediaId!)!.hasAudio) continue;
    const had = best.get(c.mediaId!);
    if (!had || c.duration > had.duration) best.set(c.mediaId!, c);
  }
  return [...music, ...best.values()];
}

/**
 * What an effect or a tool can take its beat from (beatSourceClips): the music
 * files with a steady grid first, then those whose beat is not known yet, then
 * those with a weak grid (BeatGrid.weak: most likely a voice-over or a sound
 * effect), then those known to have no beat at all (`noBeat`: analysed without
 * one, which the project does not record; store/beats.ts foundNoBeat knows it for
 * the session) and last those whose beat the user removed, each group in track
 * order; after them the sound of videos whose beat was found by hand.
 */
export function beatSources(p: Project, noBeat?: (m: MediaAsset) => boolean): Clip[] {
  const media = new Map(p.media.map((m) => [m.id, m]));
  const rank = (c: Clip) => {
    const m = media.get(c.mediaId!);
    if (m?.beats?.times.length) return m.beats.weak ? 2 : 0;
    if (m?.beatsOff) return 4;
    return m && noBeat?.(m) ? 3 : 1;
  };
  const music = musicClips(p, media);
  const ranks = new Map(music.map((c) => [c, rank(c)]));
  // A stable sort: track order within each group.
  return beatSourceClips(p, media, music.sort((a, b) => ranks.get(a)! - ranks.get(b)!));
}

/** Timeline beats inside [from, to), for snapping and for tools that work on a range. */
export function beatsBetween(p: Project, from: number, to: number): number[] {
  return timelineBeats(p)
    .filter((b) => b.time >= from - 1e-6 && b.time < to - 1e-6)
    .map((b) => b.time);
}
