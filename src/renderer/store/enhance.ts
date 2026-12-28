// Clip enhancement tools: stabilisation, noise reduction, loudness and layouts.
import type { DenoiseOptions, StabilizeOptions } from '../../shared/api';
import { api } from '../api';
import { loadArg } from './perf';
import { clipLabel, taggedName } from '../core/clipNames';
import { contentSize } from '../core/geometry';
import { setPropAt } from '../core/keyframes';
import { carryBeatSettings, swapClipMedia } from '../core/mediaswap';
import { findClip, mediaMap } from '../core/project';
import { clipHasAudio } from '../core/scene';
import { MAX_SPEED, smoothOf, speedRange } from '../core/speed';
import { clamp } from '../core/time';
import type { AnimProp, Clip, SmoothSource } from '../core/types';
import { t } from '../i18n';
import { clipsChanged, prepareDetach } from './actions';
import { edit, select, toast, useEditor } from './editor';
import { confirmTransparent, importFiles } from './media';
import { toolFailText } from './readFail';

/** Seconds of source kept around a processed range so the clip stays trimmable. */
const HANDLE = 2;
const SLOW_HANDLE = 0.5;
/** Most frames a smooth clip may have per frame of its recording (smoothing a smooth clip again multiplies them). */
const MAX_SMOOTH = 8;
export const MAX_VOLUME = 4;

let taskSeq = 0;

interface Task {
  id: string;
  /** True once `signal` was aborted: the main process was told to stop, and a result is not used. */
  cancelled: () => boolean;
  done: () => void;
}

function startTask(onProgress?: (p: number) => void, signal?: AbortSignal): Task {
  const id = `task-${++taskSeq}`;
  const off = onProgress ? api.onTaskProgress((tid, p) => tid === id && onProgress(p)) : () => undefined;
  let stopped = !!signal?.aborted;
  const stop = () => {
    stopped = true;
    void api.cancelTask(id).catch(() => undefined);
  };
  if (!stopped) signal?.addEventListener('abort', stop, { once: true });
  return {
    id,
    cancelled: () => stopped,
    done: () => {
      off();
      signal?.removeEventListener('abort', stop);
    },
  };
}

function clipMedia(clipId: string) {
  const p = useEditor.getState().project;
  const f = findClip(p, clipId);
  const m = f?.clip.mediaId ? p.media.find((x) => x.id === f.clip.mediaId) : undefined;
  // `label`: the clip's name as the timeline shows it, the base of its new name (not the file's: a copy's is a cache name).
  return f && m ? { clip: f.clip, m, label: clipLabel(p, f.clip) } : null;
}

/**
 * For a tool that is about to change these clips: true, with a toast that says so, when one of them is on
 * a locked track. The tool then changes nothing at all, not the others either. It is asked before the tool
 * asks, reads or makes anything, and once more right before the change when the tool waited in between.
 */
function stoppedByLock(clipIds: string[]): boolean {
  const p = useEditor.getState().project;
  if (!clipIds.some((id) => findClip(p, id)?.track.locked)) return false;
  toast(t('dyn.clipLocked'), 'error');
  return true;
}

/**
 * Replaces a video clip's source with a stabilised copy of the part it plays (plus handles). Aborting
 * `signal` stops the calculation: then, as after a failure, the project is left as it was, and no
 * toast is shown. Its linked sound is not touched, so only the clip's own track may stop it.
 */
export async function stabilizeClip(clipId: string, opts: StabilizeOptions, onProgress?: (p: number) => void, signal?: AbortSignal): Promise<boolean> {
  const found = clipMedia(clipId);
  if (!found || found.clip.type !== 'video') return false;
  const { clip, m, label } = found;
  if (stoppedByLock([clipId])) return false;
  if (!(await confirmTransparent(m, 'enh.stabilize')) || clipsChanged([clip], 'enh.stabilize')) return false;
  const used = clip.duration * clip.speed;
  const head = Math.min(HANDLE, clip.in);
  const tail = clamp(m.duration - clip.in - used, 0, HANDLE);
  const task = startTask(onProgress, signal);
  try {
    if (task.cancelled()) return false;
    const out = await api.stabilize(m.path, clip.in - head, used + head + tail, opts, task.id, ...loadArg('copy'));
    // Cancelled while the copy was made (or just as it was done): it stays in the cache, unused.
    if (task.cancelled()) return false;
    const name = taggedName(label, 'enh.stabilized');
    const [asset] = await importFiles([out], name);
    // Cancelled while the copy was imported: it stays in the media (the import's own step), unused.
    if (!asset || task.cancelled() || clipsChanged([clip], 'enh.stabilize') || stoppedByLock([clipId])) return false;
    // The copy holds the file from clip.in - head on, sound included: the beat grid moves with it.
    const timing = { offset: clip.in - head, length: used + head + tail };
    edit((d) =>
      swapClipMedia(
        d,
        clipId,
        asset.id,
        (c) => {
          c.in = head;
          c.name = name;
        },
        timing,
      ),
    );
    toast(t('enh.stabilizeDone'), 'success');
    return true;
  } catch (e) {
    // A stopped calculation fails on purpose: nothing to report.
    if (!task.cancelled()) toast(toolFailText(e, label), 'error');
    return false;
  } finally {
    task.done();
  }
}

/**
 * Makes the slow moments of a video clip smooth: its source is replaced by a
 * copy with made-up in-between frames, and the clip's speed is raised to match,
 * so the clip keeps its place, its length and its timing. The clip's sound
 * stays with the original file (moved to a linked audio clip when needed).
 * Aborting `signal` stops the calculation: then, as after a failure, the
 * project is left as it was. Moving the sound and the swap are one undo step.
 * Linked clips stay as they are (the sound it hands over goes to an unlocked
 * track), so only the clip's own track may stop it.
 */
export async function smoothSlowMotion(
  clipId: string,
  mode: 'flow' | 'blend',
  onProgress?: (p: number) => void,
  signal?: AbortSignal,
): Promise<boolean> {
  const found = clipMedia(clipId);
  if (!found || found.clip.type !== 'video') return false;
  const { clip, m, label } = found;
  if (stoppedByLock([clipId])) return false;
  const range = speedRange(clip);
  if (range.min > 0.98) {
    // A smoothed clip plays its copy at about normal speed: it is smooth already, not too fast.
    if (smoothOf(clip) > 1) toast(t('enh.slowmoAlready'), 'info');
    else toast(t('enh.slowmoNotSlow'), 'error');
    return false;
  }
  // Enough new frames for the slowest moment (the project may also show more frames a second than the
  // file has), as long as the fastest moment stays playable.
  const need = useEditor.getState().project.settings.fps / ((m.fps > 0 ? Math.min(60, m.fps) : 30) * range.min);
  let factor = need > 4.4 ? 8 : need > 2.2 ? 4 : 2;
  while (factor > 2 && range.max * factor > MAX_SPEED) factor /= 2;
  if (range.max * factor > MAX_SPEED) {
    toast(t('enh.slowmoTooFast'), 'error');
    return false;
  }
  // Smoothing a smooth clip again multiplies its frames: past MAX_SMOOTH it is refused.
  if (smoothOf(clip) * factor > MAX_SMOOTH) {
    toast(t('enh.slowmoTooMuch'), 'error');
    return false;
  }
  // Before any work: a clip whose copy the user declines keeps its own sound, and no step is added.
  if (!(await confirmTransparent(m, 'enh.slowmo')) || clipsChanged([clip], 'enh.slowmo')) return false;
  const used = clip.duration * clip.speed;
  // Every extra second costs a long calculation, so the room left for trimming is short here.
  const head = Math.min(SLOW_HANDLE, clip.in);
  const tail = clamp(m.duration - clip.in - used, 0, SLOW_HANDLE);
  // Where the copy's frames come from: a copy of a copy points at the first one's source.
  const from = clip.in - head;
  const source: SmoothSource = m.smoothOf
    ? { media: m.smoothOf.media, from: m.smoothOf.from + from / m.smoothOf.k, k: m.smoothOf.k * factor }
    : { media: m.id, from, k: factor };
  // A smooth clip smoothed again gets its new copy from that source file, with all its frames at once (the
  // same part of it, as many frames for each of its frames as the clip now counts). Made from the first
  // copy, it lacked that copy's missing last frames too (the interpolation stops short of a range's last
  // frame each time: 2.4 frames of the recording held at the end instead of one), and its in-between
  // frames were made up from made-up ones. From the first copy only when that file is not in the media
  // or missing. Either way the copy plays the same: its time is (the first copy's time − from) × factor.
  const p0 = useEditor.getState().project;
  const original = m.smoothOf ? p0.media.find((x) => x.id === m.smoothOf?.media) : undefined;
  const request =
    m.smoothOf && original && original.duration > 0 && useEditor.getState().runtime[original.id]?.status !== 'missing'
      ? { path: original.path, from: source.from, length: Math.min((used + head + tail) / m.smoothOf.k, original.duration - source.from), factor: source.k }
      : { path: m.path, from, length: used + head + tail, factor };
  const name = taggedName(label, 'enh.slowmoTag');
  const task = startTask(onProgress, signal);
  try {
    if (task.cancelled()) return false;
    const out = await api.slowMotion(request.path, request.from, request.length, request.factor, mode, task.id, ...loadArg('copy'));
    // Cancelled while the copy was made (or just as it was done): it stays in the cache, unused.
    if (task.cancelled()) return false;
    const [asset] = await importFiles([out], name);
    // Cancelled while the copy was imported: it stays in the media (that is the import's own step), unused.
    if (!asset || task.cancelled() || clipsChanged([clip], 'enh.slowmo') || stoppedByLock([clipId])) return false;
    // The smooth copy is silent: a video carrying its own sound hands it to a linked audio clip, in the same step.
    const sound = prepareDetach(useEditor.getState().project, clipId);
    edit((d) => {
      sound?.apply(d);
      const c = d.tracks.flatMap((tr) => tr.clips).find((x) => x.id === clipId);
      if (!c) return;
      c.mediaId = asset.id;
      c.in = head * factor;
      c.speed = c.speed * factor;
      // The speed now counts the copy's frames; the factor lets display, speed input and templates count real ones.
      c.smoothFactor = smoothOf(c) * factor;
      c.name = name;
      const copy = d.media.find((x) => x.id === asset.id);
      if (copy) copy.smoothOf = source;
      carryBeatSettings(d, m.id, asset.id);
    });
    if (sound) select([clipId, sound.audio.id]);
    toast(t('enh.slowmoDone'), 'success');
    return true;
  } catch (e) {
    // A stopped calculation fails on purpose: nothing to report.
    if (!task.cancelled()) toast(toolFailText(e, label), 'error');
    return false;
  } finally {
    task.done();
  }
}

/**
 * Replaces a clip's source with a copy of its file whose sound is cleaned. Aborting `signal` stops
 * the calculation: then, as after a failure, the project is left as it was, and no toast is shown.
 * Only this clip gets the copy, so only its own track may stop it.
 */
export async function denoiseClip(clipId: string, opts: DenoiseOptions, onProgress?: (p: number) => void, signal?: AbortSignal): Promise<boolean> {
  const found = clipMedia(clipId);
  if (!found || !clipHasAudio(found.clip, mediaMap(useEditor.getState().project))) return false;
  const { m, label } = found;
  if (stoppedByLock([clipId])) return false;
  const task = startTask(onProgress, signal);
  try {
    if (task.cancelled()) return false;
    const out = await api.denoise(m.path, opts, task.id, ...loadArg('copy'));
    // Cancelled while the copy was made (or just as it was done): it stays in the cache, unused.
    if (task.cancelled()) return false;
    const name = taggedName(label, 'enh.denoised');
    const [asset] = await importFiles([out], name);
    // Cancelled while the copy was imported: it stays in the media (the import's own step), unused.
    if (!asset || task.cancelled() || stoppedByLock([clipId])) return false;
    // The cleaned copy is the whole file on the same time base (main/media.ts denoise keeps the sound
    // where it was): it keeps the beat grid as well.
    edit((d) => swapClipMedia(d, clipId, asset.id, (c) => void (c.name = name), { offset: 0 }));
    toast(t('enh.denoiseDone'), 'success');
    return true;
  } catch (e) {
    // A stopped calculation fails on purpose: nothing to report.
    if (!task.cancelled()) toast(toolFailText(e, label), 'error');
    return false;
  } finally {
    task.done();
  }
}

/**
 * Sets clip volume so each clip's source reaches `target` LUFS, keeping the true
 * peak under -1 dBTP. Non-destructive: only the clip gain changes. Returns the
 * number of clips changed; null when a clip on a locked track stopped it (told
 * already, see stoppedByLock).
 */
export async function normalizeLoudness(clipIds: string[], target: number, onProgress?: (p: number) => void): Promise<number | null> {
  const gains = new Map<string, number>();
  const media = mediaMap(useEditor.getState().project);
  // A clip without sound is passed over below: its track does not matter.
  const heard = clipIds.filter((id) => {
    const found = clipMedia(id);
    return !!found && clipHasAudio(found.clip, media);
  });
  if (stoppedByLock(heard)) return null;
  let done = 0;
  for (const id of clipIds) {
    const found = clipMedia(id);
    if (found && clipHasAudio(found.clip, media)) {
      const { clip, m } = found;
      try {
        const { lufs, peak } = await api.measureLoudness(m.path, clip.in, clip.duration * clip.speed);
        if (Number.isFinite(lufs)) {
          const db = Math.min(target - lufs, -1 - peak);
          gains.set(id, clamp(10 ** (db / 20), 0.05, MAX_VOLUME));
        }
      } catch (e) {
        // The clip named, why in a few words; ffmpeg's lines to the console.
        toast(toolFailText(e, found.label), 'error');
      }
    }
    onProgress?.(++done / clipIds.length);
  }
  if (gains.size === 0) return 0;
  if (stoppedByLock([...gains.keys()])) return null;
  edit((d) => {
    for (const tr of d.tracks) {
      for (const c of tr.clips) {
        const g = gains.get(c.id);
        if (g === undefined) continue;
        const keys = c.keyframes.volume;
        if (keys && keys.length > 0) {
          // Keep the envelope's shape; its loudest point gets the new gain.
          const k = g / Math.max(1e-3, ...keys.map((x) => x.v));
          for (const key of keys) key.v = Math.min(MAX_VOLUME, key.v * k);
        } else c.volume = Math.round(g * 1000) / 1000;
      }
    }
  });
  return gains.size;
}

// ---------------------------------------------------------------------------
// Layout presets

export type LayoutKind = 'fit' | 'fill' | 'pip-tl' | 'pip-tr' | 'pip-bl' | 'pip-br' | 'split-v' | 'split-h' | 'thirds' | 'grid-4';

export const LAYOUTS: LayoutKind[] = ['fit', 'fill', 'pip-tl', 'pip-tr', 'pip-bl', 'pip-br', 'split-v', 'split-h', 'thirds', 'grid-4'];

interface Cell {
  x: number;
  y: number;
  w: number;
  h: number;
  /** Where a contained layer sits inside its cell (0 = left/top, 1 = right/bottom). */
  ax: number;
  ay: number;
}

const PIP_SIZE = 0.32;

/** Cells (fractions of the frame) and whether layers cover or fit inside them. */
export function layoutCells(kind: LayoutKind, W: number, H: number): { cells: Cell[]; cover: boolean } {
  const full = (x: number, y: number, w: number, h: number): Cell => ({ x, y, w, h, ax: 0.5, ay: 0.5 });
  switch (kind) {
    case 'fit':
      return { cells: [full(0, 0, 1, 1)], cover: false };
    case 'fill':
      return { cells: [full(0, 0, 1, 1)], cover: true };
    case 'split-v':
      return { cells: [full(0, 0, 0.5, 1), full(0.5, 0, 0.5, 1)], cover: true };
    case 'split-h':
      return { cells: [full(0, 0, 1, 0.5), full(0, 0.5, 1, 0.5)], cover: true };
    case 'thirds':
      return { cells: [0, 1, 2].map((i) => full(i / 3, 0, 1 / 3, 1)), cover: true };
    case 'grid-4':
      return { cells: [full(0, 0, 0.5, 0.5), full(0.5, 0, 0.5, 0.5), full(0, 0.5, 0.5, 0.5), full(0.5, 0.5, 0.5, 0.5)], cover: true };
    default: {
      // Picture in picture: same margin in pixels on both axes.
      const margin = Math.min(W, H) * 0.04;
      const mx = margin / W;
      const my = margin / H;
      const right = kind.endsWith('r');
      const bottom = kind.startsWith('pip-b');
      return {
        cells: [{ x: right ? 1 - mx - PIP_SIZE : mx, y: bottom ? 1 - my - PIP_SIZE : my, w: PIP_SIZE, h: PIP_SIZE, ax: right ? 1 : 0, ay: bottom ? 1 : 0 }],
        cover: false,
      };
    }
  }
}

const LAYOUT_TYPES = new Set<Clip['type']>(['video', 'image', 'color', 'shape']);

export function layoutTargets(): string[] {
  const s = useEditor.getState();
  return s.selection.filter((id) => {
    const f = findClip(s.project, id);
    return !!f && LAYOUT_TYPES.has(f.clip.type) && !f.track.locked;
  });
}

/** Arranges the selected visual clips (in selection order) into a layout. */
export function applyLayout(kind: LayoutKind): void {
  const ids = layoutTargets();
  if (ids.length === 0) return;
  const s = useEditor.getState();
  const { width: W, height: H, fps } = s.project.settings;
  const media = mediaMap(s.project);
  const { cells, cover } = layoutCells(kind, W, H);
  const tol = 0.5 / fps;
  edit((d) => {
    ids.forEach((id, i) => {
      const c = d.tracks.flatMap((tr) => tr.clips).find((x) => x.id === id);
      if (!c) return;
      const cell = cells[i % cells.length];
      const size = contentSize(c, c.mediaId ? media.get(c.mediaId) : undefined, W, H);
      if (!size.w || !size.h) return;
      const cw = cell.w * W;
      const ch = cell.h * H;
      // A layout is a static placement, so it replaces any motion keyframes.
      const put = (prop: AnimProp, v: number) => {
        delete c.keyframes[prop];
        setPropAt(c, prop, 0, v, tol);
      };
      let scale: number;
      let left: number;
      let top: number;
      let bw: number;
      let bh: number;
      if (cover) {
        scale = Math.max(cw / size.w, ch / size.h);
        const ex = (1 - cw / (size.w * scale)) / 2;
        const ey = (1 - ch / (size.h * scale)) / 2;
        c.crop = { left: ex, right: ex, top: ey, bottom: ey };
        [left, top, bw, bh] = [cell.x * W, cell.y * H, cw, ch];
      } else {
        scale = Math.min(cw / size.w, ch / size.h);
        c.crop = { left: 0, right: 0, top: 0, bottom: 0 };
        bw = size.w * scale;
        bh = size.h * scale;
        left = cell.x * W + (cw - bw) * cell.ax;
        top = cell.y * H + (ch - bh) * cell.ay;
      }
      put('scale', Math.round(scale * 10000) / 10000);
      put('x', Math.round(left + bw / 2 - W / 2));
      put('y', Math.round(top + bh / 2 - H / 2));
      put('rotation', 0);
    });
  });
}
