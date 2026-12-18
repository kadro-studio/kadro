// How hard one ffmpeg job may push the computer (Settings → Performance): the LoadSpec a call brings,
// checked, turned into ffmpeg arguments (threads, a preset step) and a process priority. Any option at
// its default adds no argument and makes no call, so a job without a load runs exactly as before.
// Pure Node: ffmpeg.ts, render.ts, timewarp.ts and media.ts all use it.
import os from 'node:os';
import type { LoadPriority, LoadSpec } from '../shared/api';

/** A LoadSpec from the page, checked: only valid fields are kept; undefined when nothing is left (= as before). */
export function cleanLoad(v: unknown): LoadSpec | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  const out: LoadSpec = {};
  if (typeof o.threads === 'number' && Number.isInteger(o.threads) && o.threads >= 2 && o.threads <= 64) out.threads = o.threads;
  if (o.priority === 'below' || o.priority === 'low') out.priority = o.priority;
  if (o.presetShift === 1 || o.presetShift === -1) out.presetShift = o.presetShift;
  return Object.keys(out).length ? out : undefined;
}
/** 0 (no argument) or the thread count of a cleaned LoadSpec. */
export const threadsOf = (load?: LoadSpec): number => load?.threads ?? 0;
/**
 * Lowers a spawned child's priority class ('below' → below normal, 'low' → idle on Windows). No call at all
 * for 'normal', none or a child without a pid; a child already gone is ignored.
 */
export function applyPriority(child: { pid?: number }, p?: LoadPriority): void {
  if (!child.pid || (p !== 'below' && p !== 'low')) return;
  try {
    os.setPriority(child.pid, p === 'low' ? os.constants.priority.PRIORITY_LOW : os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    // already gone
  }
}
/**
 * The encoder's thread limit: `-threads N` for libx264, libvpx-vp9 and prores_ks; `-x265-params pools=N` for
 * libx265 (its own thread pool ignores -threads); nothing for any other encoder (GPU, GIF, sound).
 */
export function encoderThreadArgs(encoder: string, load?: LoadSpec): string[] {
  const n = threadsOf(load);
  if (!n) return [];
  if (encoder === 'libx265') return ['-x265-params', `pools=${n}`];
  return encoder === 'libx264' || encoder === 'libvpx-vp9' || encoder === 'prores_ks' ? ['-threads', String(n)] : [];
}
/** ['-filter_complex_threads', N] or []. */
export const graphThreadArgs = (load?: LoadSpec): string[] => (threadsOf(load) ? ['-filter_complex_threads', String(threadsOf(load))] : []);
/** ['-filter_threads', N, '-threads', N] or []: put before '-i', so -threads is an input (decoder) option. */
export const decoderThreadArgs = (load?: LoadSpec): string[] => (threadsOf(load) ? ['-filter_threads', String(threadsOf(load)), '-threads', String(threadsOf(load))] : []);
/** x264's and x265's presets the quality levels use, fastest first. */
export const X26X_PRESETS = ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow'] as const;
/** `preset` moved one step: +1 = faster (towards ultrafast), -1 = slower; clamped at the ends; 0 or none = unchanged. */
export function shiftPreset(preset: string, shift?: number): string {
  const i = (X26X_PRESETS as readonly string[]).indexOf(preset);
  if (!shift || i < 0) return preset;
  return X26X_PRESETS[Math.max(0, Math.min(X26X_PRESETS.length - 1, i - shift))];
}
/** VP9 -cpu-used one step: +1 faster, -1 slower; 0..5 with the good deadline (libvpx treats 6..8 as 5 there), 0..8 realtime. */
export const shiftCpuUsed = (cpuUsed: number, shift: number | undefined, realtime: boolean): number =>
  shift ? Math.max(0, Math.min(realtime ? 8 : 5, cpuUsed + shift)) : cpuUsed;
