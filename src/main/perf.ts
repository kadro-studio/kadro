// What the main process does itself for Settings → Performance (perf:set): the background job limits
// (jobSlots.ts) and keeping the computer awake while an export runs. Exports are counted where they run:
// render.ts reports its export jobs from each media worker (a utility process message) and from this
// process (the IPC fallback).
import { powerSaveBlocker } from 'electron';
import type { PerfSettings } from '../shared/api';
import { dropWaiting, setExporting, setJobLimits } from './jobSlots';

/** Before the page's first perf:set: no limits, and the computer stays awake during an export. */
export const DEFAULT_PERF_SETTINGS: PerfSettings = { maxJobs: 0, holdJobs: false, keepAwake: true };
/** Field by field: maxJobs an integer 0..16, else 0; holdJobs a boolean, else false; keepAwake a boolean, else true. */
export function cleanPerfSettings(v: unknown): PerfSettings {
  const o = v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  const n = o.maxJobs;
  return {
    maxJobs: typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 16 ? n : 0,
    holdJobs: typeof o.holdJobs === 'boolean' ? o.holdJobs : false,
    keepAwake: typeof o.keepAwake === 'boolean' ? o.keepAwake : true,
  };
}
let settings: PerfSettings = { ...DEFAULT_PERF_SETTINGS };
const counts = new Map<string, number>();
let blocker: number | null = null;
const sum = () => [...counts.values()].reduce((a, b) => a + b, 0);
/** Starts or stops the sleep blocker as exports run and the setting says, and tells the job slots. */
function update(): void {
  const on = sum() > 0;
  setExporting(on);
  if (on && settings.keepAwake && blocker === null) {
    try {
      blocker = powerSaveBlocker.start('prevent-app-suspension');
    } catch (e) {
      console.warn('[perf] keep awake failed', e);
    }
  } else if ((!on || !settings.keepAwake) && blocker !== null) {
    try {
      powerSaveBlocker.stop(blocker);
    } catch (e) {
      console.warn('[perf] keep awake stop failed', e);
    }
    blocker = null;
  }
}
export function setPerf(s: PerfSettings): void {
  settings = cleanPerfSettings(s);
  setJobLimits({ maxJobs: settings.maxJobs, holdJobs: settings.holdJobs });
  update();
}
/** Export jobs running in one place: its count replaces its last one; the sum drives the hold and the blocker. */
export function exportJobs(source: 'decode' | 'encode' | 'main', count: number): void {
  const n = Number.isInteger(count) && count > 0 ? count : 0;
  if ((counts.get(source) ?? 0) === n) return;
  counts.set(source, n);
  update();
}
/**
 * The window is closed (the app quits): background jobs still waiting for their turn never start, so no
 * ffmpeg is started when perfReset releases the hold (it would outlive the app).
 */
export function dropWaitingJobs(): void {
  dropWaiting();
}
/** Every count back to 0 (blocker stopped, held jobs released); the settings stay. */
export function perfReset(): void {
  if (sum() === 0 && blocker === null) return;
  counts.clear();
  update();
}
