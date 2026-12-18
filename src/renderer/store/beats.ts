// The beat grid of the music in a project: finding it, keeping it with the
// media, and correcting it (twice or half the beats, a nudge earlier or later).
import { produce } from 'immer';
import { create } from 'zustand';
import { api } from '../api';
import { analyzeBeats, type BeatAnalysis } from '../core/beats';
import { emptySlot, mediaMap } from '../core/project';
import { canDouble, carriesSound, doubleGrid, followedBeats, halveGrid, hasBeats, makeGrid, MAX_ANALYSIS, musicClips, pastAnalysis, shiftGrid, soundOnTimeline, steadyBeatOn, timelineBeats, type TimelineBeat } from '../core/rhythm';
import { PROBLEM_TEXT, problemOf, type ReadProblem } from '../core/readProblem';
import { sourceTimeAt, speedAt } from '../core/speed';
import type { BeatGrid, Clip, MediaAsset, MediaRuntime, Project } from '../core/types';
import type { BeatJob, BeatReply } from '../engine/beatWorker';
import { usesBeat } from '../engine/fx/types';
import { getFx } from '../engine/fx/registry';
import { t } from '../i18n';
import { edit, setRuntime, toast, useEditor } from './editor';
import { errText } from './media';

const st = () => useEditor.getState();

/**
 * Pause of the background search after a file could not be read (ms): the first
 * one, and the longest it doubles to. Without it every edit would start ffmpeg
 * on the file again.
 */
const RETRY_FIRST = 30_000;
const RETRY_MAX = 10 * 60_000;

/**
 * What the analysis of a file found. `grid` is null when it has no beat at all;
 * `steady` is true only for a grid whose tempo stands out clearly (music with a
 * beat). Speech, noise and ambience give a grid too, but not a steady one. The
 * grid here never carries BeatGrid.weak: that mark is put on when a grid found
 * on its own is stored (stored()). `held` is BeatAnalysis.held: a sound with no
 * real onsets (a steady tone, a hum, a drone, a held pad, digital silence, a
 * lone click), whose grid, if any, is not a beat at all.
 */
interface Analysis {
  grid: BeatGrid | null;
  steady: boolean;
  held: boolean;
}

/** The grid an analysis gives a media when a tool asks for it by name: marked weak when its rhythm is not steady. */
function stored(a: Analysis): BeatGrid | null {
  return a.grid && !a.steady ? { ...a.grid, weak: true } : a.grid;
}

/**
 * The grid the background search keeps for a media: none for a held sound (a tone,
 * a hum, a pad bed), which counts as analysed without a beat (foundNoBeat), as
 * a file with no tempo at all does; otherwise stored(). Asked for by name (gridFor)
 * or by hand (Find the beat), such a sound still gives its grid.
 */
function foundOnItsOwn(a: Analysis): BeatGrid | null {
  return a.held ? null : stored(a);
}

/** Results by file, so the same music is never analysed twice in a session. */
const found = new Map<string, Analysis>();
const running = new Map<string, Promise<Analysis>>();

type AudioFile = Pick<MediaAsset, 'path' | 'duration' | 'size'>;
/** Another file saved at the same path (other bytes) is another key. */
const fileKey = (m: AudioFile): string => `${m.path}|${m.duration}|${m.size}`;

/**
 * Changes whenever an analysis starts or ends, so the interface can tell again
 * what the music gives (the results above are not part of the project).
 */
export const useBeatScan = create<{ rev: number }>(() => ({ rev: 0 }));
const bump = () => useBeatScan.setState((s) => ({ rev: s.rev + 1 }));

// ---------------------------------------------------------------------------
// Analysis on another thread (engine/beatWorker.ts)

let worker: Worker | null = null;
/** No Worker here (a check in Node), or one failed: analyse on this thread as before. */
let inline = typeof Worker === 'undefined';
let jobSeq = 1;
interface Job {
  read: () => Promise<Float32Array>;
  rate: number;
  resolve: (a: BeatAnalysis) => void;
  reject: (e: unknown) => void;
}
const jobs = new Map<number, Job>();

function stopWorker(w: Worker): void {
  w.terminate();
  if (worker === w) worker = null;
}

function startWorker(): Worker {
  const w = new Worker(new URL('../engine/beatWorker.ts', import.meta.url), { type: 'module' });
  w.onmessage = (ev: MessageEvent<BeatReply>) => {
    const r = ev.data;
    const job = jobs.get(r.id);
    if (!job) return;
    jobs.delete(r.id);
    if ('error' in r) job.reject(new Error(r.error));
    else job.resolve(r.analysis);
    // Nothing else to do: the moved samples are freed at once.
    if (jobs.size === 0) stopWorker(w);
  };
  w.onerror = () => {
    stopWorker(w);
    inline = true;
    const lost = [...jobs.values()];
    jobs.clear();
    // Their samples went to the dead worker: read them again and analyse here.
    for (const j of lost) j.read().then((pcm) => analyzeBeats(pcm, j.rate)).then(j.resolve, j.reject);
  };
  return w;
}

/**
 * Reads a sound and finds its beats on another thread, so a long file does not
 * stop the editor. The result is analyzeBeats' own, whole. A read that fails
 * rejects as it always did.
 */
export async function analyzeSound(read: () => Promise<Float32Array>, rate = 16000): Promise<BeatAnalysis> {
  const pcm = await read();
  if (!inline && !worker) {
    try {
      worker = startWorker();
    } catch {
      inline = true;
    }
  }
  const w = worker;
  if (inline || !w) return analyzeBeats(pcm, rate);
  return new Promise((resolve, reject) => {
    const id = jobSeq++;
    jobs.set(id, { read, rate, resolve, reject });
    try {
      // Moved, not copied: pcm is empty afterwards and nothing here reads it again.
      w.postMessage({ id, pcm, rate } satisfies BeatJob, [pcm.buffer as ArrayBuffer]);
    } catch {
      // Not movable (a refused transfer leaves the samples here, untouched): analyse them here.
      jobs.delete(id);
      if (jobs.size === 0) stopWorker(w);
      resolve(analyzeBeats(pcm, rate));
    }
  });
}

/** Finds the beats of a file (cached). */
function analyze(m: AudioFile): Promise<Analysis> {
  const key = fileKey(m);
  const done = found.get(key);
  if (done) return Promise.resolve(done);
  const busy = running.get(key);
  if (busy) return busy;
  const job = (async (): Promise<Analysis> => {
    const a = await analyzeSound(() => api.readPcm(m.path, 0, Math.min(m.duration, MAX_ANALYSIS)));
    const grid = a.bpm > 0 && a.beats.length >= 4 ? makeGrid(a.bpm, a.beats) : null;
    const result = { grid, steady: !!grid && a.steady, held: a.held === true };
    found.set(key, result);
    return result;
  })().finally(() => {
    running.delete(key);
    bump();
  });
  running.set(key, job);
  bump();
  return job;
}

// ---------------------------------------------------------------------------
// A sound that could not be read

// Why a file's sound could not be read: the file is not there, it has no sound, or it cannot be read
// (core/readProblem.ts: the export sorts its read problems the same way).
export type { ReadProblem };

/**
 * A file whose sound could not be read, and why, as an export's result keeps it
 * (ExportOutcome.beatErrors): the export window says it in the language it shows.
 */
export interface ReadIssue {
  name: string;
  problem: ReadProblem;
}

/** The short reason of a problem in the interface's language: "file not found", "the file has no sound"… */
export function problemText(problem: ReadProblem): string {
  return t(PROBLEM_TEXT[problem]);
}

/**
 * A read of a file's sound that failed, as the beat functions reject with it: the
 * message is short and translated, with the file's name ("Could not read song.mp3:
 * file not found"); `raw` keeps what ffmpeg or the system said, for the console.
 */
export class BeatReadError extends Error {
  constructor(
    readonly file: string,
    readonly raw: string,
    readonly problem: ReadProblem,
  ) {
    super(t('beat.unreadable', { name: file, reason: problemText(problem) }));
  }
}

/**
 * The text of a failed read as ffmpeg, Node or the main process gave it, without
 * Electron's "Error invoking remote method" prefix and untranslated (errText
 * would turn main/paths.ts's code for a path that is not a local file into a
 * sentence): what the console gets and what readProblem sorts.
 */
export function rawReadText(e: unknown): string {
  if (e instanceof BeatReadError) return e.raw;
  const msg = e instanceof Error ? e.message : String(e);
  return msg.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

/**
 * Sorts a failed read (the error, or the text recorded for it) by what ffmpeg or
 * the system said (core/readProblem.ts problemOf): no such file (or a path that
 * is not a file of this computer: main/paths.ts KADRO_NOT_LOCAL_FILE), a file
 * with no sound stream (a picture, a video without sound), anything else
 * (damaged, a format ffmpeg does not know, no permission).
 */
export function readProblem(e: unknown): ReadProblem {
  if (e instanceof BeatReadError) return e.problem;
  return problemOf(rawReadText(e));
}

/** The short translated reason of a failed read: "file not found", "the file has no sound"… */
export function readReason(e: unknown): string {
  return problemText(readProblem(e));
}

/** A failed read of media `m`, as the error the beat functions reject with. */
export function soundReadError(m: Pick<MediaAsset, 'name'>, e: unknown): BeatReadError {
  return e instanceof BeatReadError ? e : new BeatReadError(m.name, rawReadText(e), readProblem(e));
}

/**
 * analyze() for a media, keeping what happened in its session runtime: a file
 * that cannot be read gets a record (what ffmpeg said, and until when the
 * background search leaves it alone); a read that works clears it. `found` keeps
 * only what an analysis gave ({grid, steady}); a failed read is not cached there,
 * so it stays worth retrying, and its reason lives in the runtime. Rejects with a
 * BeatReadError.
 */
async function analyzeOf(m: MediaAsset): Promise<Analysis> {
  try {
    const a = await analyze(m);
    if (st().runtime[m.id]?.beatError?.path === m.path) setRuntime(m.id, { beatError: null });
    return a;
  } catch (e) {
    const raw = rawReadText(e);
    // A relink meanwhile keeps its own state.
    if (st().project.media.find((x) => x.id === m.id)?.path === m.path) {
      const prev = st().runtime[m.id]?.beatError;
      const now = Date.now();
      // A failure inside the pause (two callers sharing one job) does not double it.
      const wait = !prev || prev.path !== m.path ? RETRY_FIRST : now >= prev.retryAt ? Math.min(RETRY_MAX, prev.wait * 2) : prev.wait;
      // The interface gives the short reason; what ffmpeg said goes to the console, once per file and
      // kind of failure (ffmpeg's text differs from run to run: it names memory addresses).
      if (!prev || prev.path !== m.path || readProblem(prev.reason) !== readProblem(raw)) console.warn(`Kadro: could not read the sound of ${m.path}: ${raw}`);
      setRuntime(m.id, { beatError: { path: m.path, reason: raw, retryAt: now + wait, wait } });
    }
    throw soundReadError(m, e);
  }
}

/** True while the background search leaves a file alone after it could not be read. */
function resting(m: MediaAsset): boolean {
  const f = st().runtime[m.id]?.beatError;
  return !!f && f.path === m.path && Date.now() < f.retryAt;
}

/** Gives a media a grid as an editing step; it also takes back a removal (Find the beat, ÷2, ×2, nudges). */
function setGrid(mediaId: string, grid: BeatGrid): void {
  edit((d) => {
    const m = d.media.find((x) => x.id === mediaId);
    if (!m) return;
    m.beats = grid;
    delete m.beatsOff;
  });
}

/**
 * Gives a media its grid in the project and in every undo and redo state that
 * has the media without one. What analysis finds is a fact about the file, not
 * an editing step: undo must neither lose it nor stop at it. With `saved`, the
 * saved state gets it too, so finding it is not an unsaved change: that is for
 * a grid the background search finds again on its own when the file is opened
 * again (the same file gives the same grid), so a file saved without it loses
 * nothing. Without `saved`, the project counts as changed until it is saved, so
 * the grid reaches the file. Corrections by hand are edits, saved as usual.
 *
 * `path` is the file that was analysed. The media may point at another file by
 * the time the analysis ends (a template slot filled again, a relink), or have
 * pointed at another one in older undo states: those are left alone. So are
 * states in which the user removed the beat.
 */
function setGridEverywhere(mediaId: string, path: string, grid: BeatGrid, saved: boolean): void {
  // One copy per state object: states that were one object stay one object,
  // so a saved project stays saved and undo back to it is clean again.
  const done = new Map<Project, Project>();
  const patch = (p: Project): Project => {
    let out = done.get(p);
    if (!out) {
      out = produce(p, (d) => {
        const m = d.media.find((x) => x.id === mediaId);
        if (m && !m.beats && !m.beatsOff && m.path === path) m.beats = grid;
      });
      done.set(p, out);
    }
    return out;
  };
  useEditor.setState((s) => ({
    project: patch(s.project),
    savedProject: saved ? patch(s.savedProject) : s.savedProject,
    past: s.past.map((p) => patch(p)),
    future: s.future.map((p) => patch(p)),
    txBase: s.txBase ? patch(s.txBase) : null,
  }));
}

/**
 * True when the background search would find the grid of this media again on its
 * own after the project is opened again: something follows the beat, and the
 * media is an audio file (the search never analyses the sound of a video).
 */
function foundAgain(p: Project, m: MediaAsset): boolean {
  return m.kind === 'audio' && projectUsesBeat(p);
}

/**
 * The grid of a media: the one it has, or a newly found one (kept with the
 * project, not an undo step). The file was asked for by name (Beat markers,
 * keyframed moves on the beat, auto montage, the music an effect follows), so a
 * beat that is not steady is kept too, marked weak (BeatGrid.weak): the tool
 * uses it, and an effect pinned to the file follows it, but it adds nothing to
 * all the music while other sound has a steady beat. Unless the background
 * search would find it again (foundAgain; never for a held sound, to which it
 * gives no grid), the project counts as changed, so the grid is saved. When the
 * user removed the beat of that file, the tool gets the beat for its run and the
 * project keeps the removal (nothing is stored).
 * Rejects with a BeatReadError when the sound cannot be read.
 */
export async function gridFor(mediaId: string): Promise<BeatGrid | null> {
  const m = st().project.media.find((x) => x.id === mediaId);
  if (!m) return null;
  if (m.beats) return m.beats;
  if (!m.path || !m.hasAudio) return null;
  const a = await analyzeOf(m);
  const grid = stored(a);
  // Removed by the user (before or during the analysis): only this run uses it.
  const now = st().project.media.find((x) => x.id === mediaId);
  if (now?.beatsOff && now.path === m.path) return grid;
  if (grid) setGridEverywhere(mediaId, m.path, grid, !a.held && foundAgain(st().project, m));
  // What the media has now: another file may have taken its place while this one was analysed.
  return st().project.media.find((x) => x.id === mediaId)?.beats ?? null;
}

/**
 * Shortest stretch analysed (seconds): a shorter one is read together with the
 * music before it, as a second or two give no tempo (analyzeRange).
 */
const MIN_READ = 60;

/**
 * Beats in [from, from + len) of a file, in seconds of the file: found now, in
 * stretches of at most MAX_ANALYSIS, and not kept anywhere. Null when there is
 * no tempo there. A read that fails rejects (with what ffmpeg said).
 *
 * `after` says the music goes on from before `from`: the tempo and the last beat
 * of a grid that ends before `from` (0 and -Infinity when it has no beat there).
 * A stretch that continues music (one after the first, or the first after
 * `after`) is read from 1 s before its start, so a beat right at the seam is
 * heard, and keeps what it heard from half a beat before its start: the analysis
 * may place a beat right at the seam a hair before it, and the read before the
 * seam ends too soon to hear it. When the last beat kept lies more than a beat
 * before the seam, it keeps what it heard from half a beat after that one: the
 * read before the seam can end without the beats between its last one and the
 * seam (music heard at double time, a rest); with no beat before the seam at all
 * (`after` without one), all it heard. At a seam, a beat within half a beat (at
 * the first tempo: `after`'s, or the first stretch's) of the last one kept is
 * that beat, found again. So with `after` the first beat may lie up to a second
 * before `from`. A stretch shorter than MIN_READ is read with the music before
 * it, never alone. A stretch with fewer than 4 beats (the rule analyze() uses)
 * adds nothing.
 */
export async function analyzeRange(path: string, from: number, len: number, after?: { bpm: number; last: number }): Promise<BeatGrid | null> {
  const end = from + len;
  const times: number[] = [];
  let bpm = after && after.bpm > 0 ? after.bpm : 0;
  let last = after ? after.last : -Infinity;
  for (let at = from; at < end - 1e-3; at += MAX_ANALYSIS) {
    const to = Math.min(end, at + MAX_ANALYSIS);
    const lead = at > from || after ? 1 : 0;
    const read = Math.max(0, Math.min(at - lead, to - MIN_READ));
    const a = await analyzeSound(() => api.readPcm(path, read, to - read));
    if (!(a.bpm > 0) || a.beats.length < 4) continue;
    if (!bpm) bpm = a.bpm;
    const seam = last;
    // After a lead-in, from half a beat before the seam, or from half a beat after the last beat kept when that lies
    // further back (beats the read before the seam did not give; with no beat before it, all the lead-in heard);
    // the start of the range, from that start.
    const first = lead ? Math.min(at - 30 / bpm, seam + 30 / bpm) : at - 1e-6;
    for (const s of a.beats) {
      const x = read + s;
      if (x < first || x >= to) continue;
      // Found again: the last beat of the music before the seam.
      if (x - seam <= 30 / bpm) continue;
      times.push(Math.round(x * 1000) / 1000);
    }
    if (times.length) last = times[times.length - 1];
  }
  return times.length ? { bpm, times } : null;
}

/**
 * The beats of file `m` from its start up to `end` (seconds of the file), for a
 * part that reaches past the stretch its grid is found in: `grid` (the file's,
 * with the user's corrections) before MAX_ANALYSIS, then the beats after it,
 * found now (analyzeRange, continuing the grid at the seam). Not kept anywhere.
 * Rejects with a BeatReadError when the sound cannot be read.
 */
export async function beatsThrough(m: MediaAsset, grid: BeatGrid, end: number): Promise<number[]> {
  const times = grid.times.filter((x) => x < MAX_ANALYSIS && x < end);
  if (end <= MAX_ANALYSIS + 1e-3) return times;
  try {
    const more = await analyzeRange(m.path, MAX_ANALYSIS, end - MAX_ANALYSIS, { bpm: grid.bpm, last: times.length ? times[times.length - 1] : -Infinity });
    if (more) for (const x of more.times) times.push(x);
  } catch (e) {
    throw soundReadError(m, e);
  }
  return times;
}

/** analyzeRange's `after` for music that goes on from before the range but has no grid there: a lead-in, no seam. */
const NO_GRID = { bpm: 0, last: -Infinity };

/**
 * A grid as a tool takes it for a clip that starts at `inPt` (seconds of the file): a beat up to `edge` before
 * the in point (half a frame: the analysis can place a beat a few milliseconds early, so a clip cut right on a
 * beat would leave that beat out) is moved onto it, so the tool puts it on the clip's first frame, the frame
 * snapping gives it anyway. Not when a beat already lies within `edge` after the in point. A copy when it moves
 * one; the file's grid is never changed.
 */
function onFirstFrame(grid: BeatGrid, inPt: number, edge: number): BeatGrid {
  const t = grid.times;
  // The first beat at or after the in point (core/rhythm.ts clipBeats' rule).
  let lo = 0;
  let hi = t.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (t[mid] < inPt - 1e-6) lo = mid + 1;
    else hi = mid;
  }
  if (lo === 0 || t[lo - 1] < inPt - edge || (lo < t.length && t[lo] < inPt + edge)) return grid;
  const times = t.slice();
  times[lo - 1] = inPt;
  return { ...grid, times };
}

/** The beats of a read for one clip that fall in its part, from `inPt` on (a beat right on its first frame included: onFirstFrame). */
function ownPart(g: BeatGrid | null, inPt: number, edge: number): BeatGrid | null {
  const times = g ? g.times.filter((x) => x >= inPt - edge) : [];
  return g && times.length ? onFirstFrame({ bpm: g.bpm, times }, inPt, edge) : null;
}

/**
 * The beats a tool puts on one clip (Beat markers, moves written as keyframes):
 * the file's grid (gridFor), or for a clip that plays past the stretch the grid
 * is found in, the grid up to there (with the user's corrections) and the beats
 * of the rest of the clip, found now (beatsThrough); a clip that starts after
 * that stretch gets the beats of its own part, read with a lead-in (a read
 * hears no attack in its first hundredths of a second). The beats found now are
 * not kept: the ticks, snapping and live effects follow the file's grid only.
 * A beat right on the clip's first frame counts, even when the analysis placed
 * it a hair before the in point (onFirstFrame: half a frame of the project at
 * the clip's starting speed); playback and the export (core/rhythm.ts
 * clipBeats) are left as they were.
 * Rejects with a BeatReadError when the sound cannot be read.
 */
export async function gridForClip(c: Clip, m: MediaAsset): Promise<BeatGrid | null> {
  const edge = (0.5 / st().project.settings.fps) * speedAt(c, 0);
  if (!pastAnalysis(c, m)) {
    const grid = await gridFor(m.id);
    return grid && onFirstFrame(grid, c.in, edge);
  }
  if (!m.path) return null;
  const end = c.in + c.duration * c.speed;
  try {
    if (c.in >= MAX_ANALYSIS) return ownPart(await analyzeRange(m.path, c.in, end - c.in, NO_GRID), c.in, edge);
    const grid = await gridFor(m.id);
    // No beat in the stretch the grid is found in: only the part after it can have some. It is read with a
    // lead-in as well (a beat right at the seam is heard), keeping only the beats inside the clip's part.
    if (!grid) return ownPart(await analyzeRange(m.path, MAX_ANALYSIS, end - MAX_ANALYSIS, NO_GRID), c.in, edge);
    const times = await beatsThrough(m, grid, end);
    return times.length ? onFirstFrame({ bpm: grid.bpm, times }, c.in, edge) : null;
  } catch (e) {
    throw soundReadError(m, e);
  }
}

/**
 * Finds the beat of a clip's music at the user's request (one undo step), telling
 * how it went. The grid is stored without BeatGrid.weak, steady or not: the user
 * has said this is the music (a weak grid found on its own becomes a full one).
 */
export async function findBeats(mediaId: string): Promise<boolean> {
  const m = st().project.media.find((x) => x.id === mediaId);
  if (!m || !m.path || !m.hasAudio) return false;
  toast(t('beat.working'));
  try {
    const { grid, steady } = await analyzeOf(m);
    // Another file was put in its place meanwhile: these beats are not its own.
    if (st().project.media.find((x) => x.id === mediaId)?.path !== m.path) return false;
    if (!grid) {
      toast(t('beat.none'), 'error');
      return false;
    }
    setGrid(mediaId, grid);
    // Asked for by hand, a beat that is not steady is kept, but the user is told to check it.
    if (steady) toast(t('beat.found', { bpm: grid.bpm, n: grid.times.length }), 'success');
    else toast(t('beat.foundWeak', { bpm: grid.bpm, n: grid.times.length }), 'info');
    return true;
  } catch (e) {
    // The file's name and a short reason ("file not found"); what ffmpeg said is in the console.
    toast(soundReadError(m, e).message, 'error');
    return false;
  }
}

/**
 * Removes the beat of a file (one undo step) and remembers that the user did:
 * nothing finds it again on its own, only Find the beat (or undo). Without a
 * grid it does nothing.
 */
export function clearBeats(mediaId: string): void {
  edit((d) => {
    const m = d.media.find((x) => x.id === mediaId);
    if (!m?.beats) return;
    delete m.beats;
    m.beatsOff = true;
  });
}

function change(mediaId: string, f: (g: BeatGrid) => BeatGrid): void {
  const g = st().project.media.find((x) => x.id === mediaId)?.beats;
  if (g) setGrid(mediaId, f(g));
}

/** Twice as many beats; nothing changes when they would be too many or too close (canDouble: the ×2 button is off then). */
export function doubleBeats(mediaId: string): void {
  const g = st().project.media.find((x) => x.id === mediaId)?.beats;
  if (g && canDouble(g)) setGrid(mediaId, doubleGrid(g));
}

/** Keeps every second beat (`odd` keeps the other half). */
export function halveBeats(mediaId: string, odd = false): void {
  change(mediaId, (g) => halveGrid(g, odd));
}

export function shiftBeats(mediaId: string, dt: number): void {
  change(mediaId, (g) => shiftGrid(g, dt));
}

/** True when something in the project follows the music's beat. */
export function projectUsesBeat(p: Project): boolean {
  for (const tr of p.tracks) {
    for (const c of tr.clips) {
      if (c.animLoop?.beat) return true;
      for (const e of c.effects) {
        if (!e.enabled || e.beat?.markers) continue;
        const def = getFx(e.type);
        if (def && usesBeat(def)) return true;
      }
    }
  }
  return false;
}

/**
 * Music clips on the timeline whose file has no beat grid yet and may still get
 * one on its own: a file already analysed without any beat (a held sound such as
 * a tone or a pad bed included) is left out, as asking again would give the same
 * answer, and so is a file whose beat the user removed. A file analysed without a
 * steady beat is in: its grid is stored, marked weak.
 */
export function musicWithoutBeats(p: Project): Clip[] {
  const media = mediaMap(p);
  return musicClips(p, media).filter((c) => {
    const m = media.get(c.mediaId!);
    if (!m || m.beats || m.beatsOff) return false;
    return !foundNoBeat(m);
  });
}

/**
 * True when the analysis of a media's file (this session) found no beat at all: no
 * tempo, fewer than 4 beats, or a held sound (a tone, a hum, a pad bed: its grid is
 * no beat, foundOnItsOwn), so the background search gives the media no grid and
 * asking again gives none. The project does not record it. beatSources ranks such
 * music after a weak grid, so a short sound effect is never the default beat source
 * ahead of a song the analysis doubts.
 */
export function foundNoBeat(m: MediaAsset): boolean {
  return noBeatFound(m) !== null;
}

/**
 * How the analysis of a media's file (this session) found no beat, for a media without a grid:
 * 'none' (no tempo, fewer than 4 beats: Find the beat finds none either), 'held' (a held sound
 * such as a tone, a hum or a pad bed: the background search keeps no grid, but Find the beat, or
 * a tool asking for the file by name, gets the grid the analysis found), or null (not analysed,
 * or a beat the search keeps).
 */
export function noBeatFound(m: MediaAsset): 'none' | 'held' | null {
  if (!m.path || m.beats) return null;
  const done = found.get(fileKey(m));
  if (!done) return null;
  if (!done.grid) return 'none';
  return done.held ? 'held' : null;
}

/** True when some of the beats lie in [from, to) (seconds on the timeline; the whole timeline by default). */
function beatsIn(beats: TimelineBeat[], from = -Infinity, to = Infinity): boolean {
  let lo = 0;
  let hi = beats.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (beats[mid].time < from - 1e-6) lo = mid + 1;
    else hi = mid;
  }
  return lo < beats.length && beats[lo].time < to - 1e-6;
}

/** True when a clip plays (on the timeline) somewhere in [from, to). */
function playsIn(c: Clip, from: number, to: number): boolean {
  return c.start < to && c.start + c.duration > from;
}

/**
 * True when the timeline has no beat in [from, to) (anywhere by default) because
 * the user removed the beat of the sound there: a clip that carries the sound of
 * such a file plays in that stretch. A file referenced only by a picture (its
 * sound detached and deleted) does not count.
 */
export function beatRemoved(p: Project, from = -Infinity, to = Infinity): boolean {
  if (beatsIn(timelineBeats(p), from, to)) return false;
  const media = mediaMap(p);
  for (const tr of p.tracks) {
    for (const c of tr.clips) {
      if (c.mediaId && carriesSound(c) && playsIn(c, from, to) && media.get(c.mediaId)?.beatsOff) return true;
    }
  }
  return false;
}

/**
 * Gives the music on the timeline the grids it lacks (not an undo step), one
 * file after the other; a job already running for a file is joined, not
 * repeated. A beat that is not steady is stored too, marked weak (BeatGrid.weak):
 * a voice-over, a sound effect or ambience then adds no stray hits to the music
 * next to it, and a lone song the analysis doubts still gives its beats. A held
 * sound (a tone, a hum, a drone, a pad bed: BeatAnalysis.held) gets no grid and
 * counts as analysed without a beat (foundNoBeat), as it has none to give. While
 * something follows the beat, what this search finds it finds again when the
 * project is opened again, so the saved state gets it too (setGridEverywhere,
 * foundAgain). A search asked for while nothing follows the beat yet (the
 * Dynamics window before it adds an effect or writes moves, velocity on the
 * beat) leaves the project changed instead, as gridFor does: the grids reach
 * the file, and undoing the tool does not leave a clean project holding them.
 *
 * `onRead` is called once, before the first file that has to be read (a result
 * known from earlier needs no reading). `onError` gets each file whose sound
 * could not be read, with the error (a BeatReadError). With `rest` (the quiet
 * search and an export's wait), a file still in its pause after a failed read is
 * not read again, and `onError` gets the reason recorded for it (what ffmpeg
 * said: readReason sorts it); nor is a file that was missing when the project
 * was opened or the file imported (`onError` gets "file not found" for it).
 */
async function fillGrids(onRead: () => void, onError: (m: MediaAsset, e: unknown) => void, rest: boolean): Promise<void> {
  const missing = musicWithoutBeats(st().project);
  let told = false;
  for (const c of missing) {
    const m = st().project.media.find((x) => x.id === c.mediaId);
    // Removed by the user meanwhile: it stays without a beat.
    if (!m || m.beatsOff) continue;
    const failed = st().runtime[m.id]?.beatError;
    if (rest && failed && resting(m)) {
      onError(m, failed.reason);
      continue;
    }
    // Not there when the project was opened or the file imported (runtime status): neither the background search nor
    // an export reads it, so the export has the beats the preview has (the beat field and the export's warning say
    // the file is not found). The user's own search tries it (the file may be back); "Locate file…" refreshes it.
    if (rest && st().runtime[m.id]?.status === 'missing') {
      onError(m, new BeatReadError(m.name, `not read: ${m.path} was missing when it was opened`, 'notFound'));
      continue;
    }
    if (!told && !found.has(fileKey(m))) {
      told = true;
      onRead();
    }
    try {
      const grid = foundOnItsOwn(await analyzeOf(m));
      if (grid) setGridEverywhere(m.id, m.path, grid, foundAgain(st().project, m));
    } catch (e) {
      onError(m, e);
    }
  }
}

/**
 * Makes sure the music on the timeline has its beat grid, analysing what lacks
 * one (fillGrids). `quiet` is the background search: it shows nothing and leaves
 * a file alone while its pause after a failed read lasts, or when it was missing
 * at open; asked for by the user, every file is tried. Returns true when the
 * timeline has beats afterwards, from any clip whose sound has a grid, a video's
 * sound whose beat was found by hand included.
 */
export async function ensureBeats(quiet = false): Promise<boolean> {
  await fillGrids(
    () => {
      if (!quiet) toast(t('beat.working'));
    },
    (m, e) => {
      // The file's name and a short reason ("file not found"); what ffmpeg said is in the console.
      if (!quiet) toast(soundReadError(m, e).message, 'error');
    },
    quiet,
  );
  return hasBeats(st().project);
}

/**
 * Before an export: finds the grids the music still lacks (a job the watcher
 * already runs is awaited, not repeated; a file in its pause after a failed
 * read is not read again, nor one missing at open: the preview has no beats
 * from it either). Never rejects. Returns each file whose sound could not be
 * read or was not there, with why (readProblem), for the export window to say
 * in the language it shows ("song.mp3: file not found"); no steady beat is not
 * an error (the preview has no hits either). Anything else that goes wrong is
 * only logged: the files read until then keep their grids.
 */
export async function beatsForExport(onRead: () => void): Promise<ReadIssue[]> {
  const errors: ReadIssue[] = [];
  try {
    await fillGrids(onRead, (m, e) => errors.push({ name: m.name, problem: readProblem(e) }), true);
  } catch (e) {
    console.warn(`Kadro: the beat search before the export stopped: ${errText(e)}`);
  }
  return errors;
}

/**
 * Why the music an effect follows has no beat although it is on the timeline:
 * "name: short reason" for the file that could not be read ("song.mp3: file not
 * found"), or null. `media` is the file the effect is pinned to (EffectBeat.media),
 * as in musicBeatStatus. A record whose pause is over still counts: it is the
 * last thing known about the file.
 */
export function musicReadError(p: Project, runtime: Record<string, MediaRuntime>, media?: string): string | null {
  // Nothing failed this session (the usual case): nothing to look up.
  let failed = false;
  for (const id in runtime) {
    if (runtime[id]?.beatError) {
      failed = true;
      break;
    }
  }
  if (!failed) return null;
  const files = media && soundOnTimeline(p, media) ? [p.media.find((m) => m.id === media)] : musicWithoutBeats(p).map((c) => p.media.find((m) => m.id === c.mediaId));
  for (const m of files) {
    if (!m || m.beats || m.beatsOff) continue;
    const f = runtime[m.id]?.beatError;
    // A string, built the same way each time: the interface selects it from the store.
    if (f && f.path === m.path) return `${m.name}: ${readReason(f.reason)}`;
  }
  return null;
}

/**
 * What the music an effect follows gives it over a stretch of the timeline, in
 * the order they are checked (STATUS_ORDER):
 * - 'ok': beats of the music it follows fall in the stretch;
 * - 'searching': the beat of a sound there is being found (or is about to be);
 * - 'unreadable': the sound of a file there could not be read, or the file is not
 *   there (MusicBeat.problem; for that file this stands while another try runs);
 * - 'pastAnalysis': the part of a long file played there comes after the
 *   stretch its beat is found in (MAX_ANALYSIS);
 * - 'unsteady': a file there has a weak grid, left out of all the music while
 *   other sound has a steady one; or it was analysed and has no beat at all
 *   (then it has no grid: no tempo, or a held sound such as a tone or a pad bed);
 * - 'notAnalysed': the sound there is a video's own, whose beat Kadro finds
 *   only when asked to ("Find the beat"), never on its own;
 * - 'off': the user removed the beat of the sound there;
 * - 'outside': music is on the timeline, but none plays in the stretch, or its
 *   beats fall outside the part that plays;
 * - 'noMusic': no sound on the timeline at all.
 */
export type MusicBeatStatus = 'ok' | 'searching' | 'unreadable' | 'pastAnalysis' | 'unsteady' | 'notAnalysed' | 'off' | 'outside' | 'noMusic';

/** The statuses from the best news to the worst: among the sounds of a stretch, the first that applies is told. */
const STATUS_ORDER: readonly MusicBeatStatus[] = ['ok', 'searching', 'unreadable', 'pastAnalysis', 'unsteady', 'notAnalysed', 'off', 'outside', 'noMusic'];

export interface MusicBeat {
  status: MusicBeatStatus;
  /** The file it is about (the first in track order when several give the status); none with 'ok' and 'noMusic'. */
  media?: MediaAsset;
  /**
   * With 'unreadable': why, as core/readProblem.ts sorts it (e.g. 'notFound'). The kind, not words: a status
   * kept across renders (the effect's beat field memoizes it) is worded where it is shown, in the language of
   * that moment (BeatControls.tsx beatStatusText), so a language switch never leaves the old words on screen.
   */
  problem?: ReadProblem;
}

/** Why one clip whose sound plays in the stretch [from, to) gives the effect no beat there (musicBeatStatus). */
function clipBeatStatus(c: Clip, m: MediaAsset, runtime: Record<string, MediaRuntime>, from: number, to: number, pinned: boolean, steady: boolean): MusicBeat {
  if (m.beatsOff) return { status: 'off', media: m };
  const long = pastAnalysis(c, m);
  // The part played in the stretch reaches past the stretch of the file the beat is found in ...
  const past = long && sourceTimeAt(c, Math.min(c.duration, to - c.start)) > MAX_ANALYSIS + 1e-3;
  // ... or lies wholly after it: no search, on its own or by hand, gives beats there.
  const allPast = long && sourceTimeAt(c, Math.max(0, from - c.start)) >= MAX_ANALYSIS - 1e-3;
  if (m.beats?.times.length) {
    if (past) return { status: 'pastAnalysis', media: m };
    if (m.beats.weak && !pinned && steady) return { status: 'unsteady', media: m };
    return { status: 'outside', media: m };
  }
  const key = fileKey(m);
  const rt = runtime[m.id];
  const failed = rt?.beatError && rt.beatError.path === m.path ? rt.beatError : null;
  // Not there: missing when the project was opened or the file imported (runtime status), or its path was an
  // address, which a project file loses as it names files only (core/project.ts fileOnly). Not an empty template
  // slot (musicBeatStatus leaves those out). Nothing reads it until it is located again.
  const gone = !m.path || rt?.status === 'missing';
  // A file that cannot be read says so first; otherwise "searching" would promise beats that cannot come.
  if (allPast && !failed && !gone) return { status: 'pastAnalysis', media: m };
  // The last read of this file failed: that stands while another try runs (the background search
  // tries again now and then; the field would flicker to "searching" each time).
  if (failed) return { status: 'unreadable', media: m, problem: readProblem(failed.reason) };
  if (running.has(key)) return { status: 'searching', media: m };
  if (gone) return { status: 'unreadable', media: m, problem: 'notFound' };
  if (m.kind !== 'audio') return { status: 'notAnalysed', media: m };
  // Audio files are analysed on their own; a grid just found is about to be stored (never that of a held sound,
  // which the search keeps none of: foundOnItsOwn).
  const done = found.get(key);
  if (!done || (done.grid && !done.held)) return { status: 'searching', media: m };
  return { status: past ? 'pastAnalysis' : 'unsteady', media: m };
}

/**
 * Why an effect that follows the music has beats to hit or not, over `range`
 * (the effect's clip, [start, end) on the timeline; the whole timeline by
 * default). `media` is the file it is pinned to (EffectBeat.media); while no
 * clip of it carries sound on the timeline, the effect follows all the music and
 * so does this. Every sound that plays in the range is looked at (only the
 * pinned file's when pinned) and the first status of STATUS_ORDER that one of
 * them gives is returned, with the file it is about. `runtime` gives the read
 * failures and missing files of this session; a file whose path was an address
 * (taken away when the project was opened) is missing too. Empty template slots
 * are left out.
 */
export function musicBeatStatus(p: Project, runtime: Record<string, MediaRuntime>, media?: string, range?: { start: number; end: number }): MusicBeat {
  const pinned = !!media && soundOnTimeline(p, media);
  const from = range ? range.start : -Infinity;
  const to = range ? range.end : Infinity;
  if (beatsIn(followedBeats(p, pinned ? { media } : undefined), from, to)) return { status: 'ok' };
  const assets = mediaMap(p);
  const steady = steadyBeatOn(p);
  let best: MusicBeat | null = null;
  // The first file whose sound is on the timeline, for 'outside'.
  let sound: MediaAsset | undefined;
  for (const tr of p.tracks) {
    for (const c of tr.clips) {
      if (!c.mediaId || !carriesSound(c) || (pinned && c.mediaId !== media)) continue;
      const m = assets.get(c.mediaId);
      // An empty template slot still waits for the user's file: it has no sound yet. A file that is not there,
      // with its path or without (an address taken away), counts: it is told as not found (clipBeatStatus).
      if (!m || emptySlot(m) || !m.hasAudio) continue;
      sound ??= m;
      if (!playsIn(c, from, to)) continue;
      const s = clipBeatStatus(c, m, runtime, from, to, pinned, steady);
      if (!best || STATUS_ORDER.indexOf(s.status) < STATUS_ORDER.indexOf(best.status)) best = s;
    }
  }
  if (best) return best;
  return sound ? { status: 'outside', media: sound } : { status: 'noMusic' };
}

let timer: ReturnType<typeof setTimeout> | null = null;

/**
 * Keeps the beat available while the project needs it: whenever the project
 * changes and something in it follows the beat, music without a grid is
 * analysed in the background.
 */
export function watchBeats(): () => void {
  let seen = st().project;
  const check = () => {
    timer = null;
    const p = st().project;
    if (projectUsesBeat(p) && musicWithoutBeats(p).length) void ensureBeats(true);
  };
  const unsub = useEditor.subscribe((s) => {
    if (s.project === seen) return;
    seen = s.project;
    if (timer) clearTimeout(timer);
    timer = setTimeout(check, 400);
  });
  return () => {
    unsub();
    if (timer) clearTimeout(timer);
  };
}
