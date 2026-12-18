// Settings → Performance in the page: the modes and their values, and the one place that decides which
// job gets which load (loadSpecFrom). It has no runtime imports, so the modules that call it (the exporter,
// the tools, the AI tasks) stay free of the prefs store: store/prefs.ts registers where the settings are read.
import type { HwEncoder, LoadPriority, LoadSpec, PerfSettings } from '../../shared/api';

export type PerfMode = 'fast' | 'balanced' | 'background' | 'custom';
export interface PerfPrefs {
  mode: PerfMode;
  threads: number;
  priority: LoadPriority;
  presetShift: -1 | 0 | 1;
  maxJobs: number;
  holdJobs: boolean;
  paceFps: number;
  keepAwake: boolean;
}
export type PerfValues = Omit<PerfPrefs, 'mode' | 'keepAwake'>;
export type LoadKind = 'export' | 'proxy' | 'copy';
export const DEFAULT_PERF: PerfPrefs = { mode: 'fast', threads: 0, priority: 'normal', presetShift: 0, maxJobs: 0, holdJobs: false, paceFps: 0, keepAwake: true };
export const PERF_MODE_IDS = ['fast', 'balanced', 'background'] as const;
/** Export frame rate limits offered; 0 = no limit. */
export const PACE_CHOICES = [0, 60, 30, 15];
/** Background jobs at once offered; 0 = no limit. */
export const JOB_CHOICES = [0, 1, 2, 3, 4];
/** Brand names (not translated). */
export const HW_ENCODER_NAMES: Record<HwEncoder, string> = { nvenc: 'NVIDIA NVENC', qsv: 'Intel Quick Sync', amf: 'AMD AMF' };
export const halfThreads = (cpu: number): number => Math.max(2, Math.floor(cpu / 2));
export function modeValues(mode: 'fast' | 'balanced' | 'background', cpu: number): PerfValues {
  if (mode === 'balanced') return { threads: 0, priority: 'below', presetShift: 0, maxJobs: 2, holdJobs: true, paceFps: 0 };
  if (mode === 'background') return { threads: halfThreads(cpu), priority: 'low', presetShift: 0, maxJobs: 1, holdJobs: true, paceFps: 30 };
  return { threads: 0, priority: 'normal', presetShift: 0, maxJobs: 0, holdJobs: false, paceFps: 0 };
}
const isInt = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;
/** Saved settings, field by field: each missing or invalid field gets DEFAULT_PERF's value. */
export function normalizePerf(raw: unknown): PerfPrefs {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    mode: o.mode === 'fast' || o.mode === 'balanced' || o.mode === 'background' || o.mode === 'custom' ? o.mode : 'fast',
    threads: isInt(o.threads, 2, 64) ? o.threads : 0,
    priority: o.priority === 'normal' || o.priority === 'below' || o.priority === 'low' ? o.priority : 'normal',
    presetShift: o.presetShift === -1 || o.presetShift === 1 ? o.presetShift : 0,
    maxJobs: isInt(o.maxJobs, 0, 16) ? o.maxJobs : 0,
    holdJobs: typeof o.holdJobs === 'boolean' ? o.holdJobs : false,
    paceFps: PACE_CHOICES.includes(o.paceFps as number) ? (o.paceFps as number) : 0,
    keepAwake: typeof o.keepAwake === 'boolean' ? o.keepAwake : true,
  };
}
/** The values in force: a named mode's, or the stored fields for 'custom'. */
export function perfValues(perf: unknown, cpu: number): PerfValues {
  const p = normalizePerf(perf);
  if (p.mode !== 'custom') return modeValues(p.mode, cpu);
  const { mode: _m, keepAwake: _k, ...v } = p;
  return v;
}
/**
 * Which job gets which option; undefined when none applies (the call stays as it was). An export (its encoder,
 * sound layout and decoders) gets threads, priority and the preset step; a proxy threads and priority; a tool
 * copy (its bytes reach exports and it is cached by name) the priority only.
 */
export function loadSpecFrom(perf: unknown, kind: LoadKind, cpu: number): LoadSpec | undefined {
  const v = perfValues(perf, cpu);
  const out: LoadSpec = {};
  if (kind !== 'copy' && v.threads > 0) out.threads = v.threads;
  if (v.priority !== 'normal') out.priority = v.priority;
  if (kind === 'export' && v.presetShift !== 0) out.presetShift = v.presetShift;
  return Object.keys(out).length ? out : undefined;
}
export function perfSettingsFrom(perf: unknown): PerfSettings {
  const v = perfValues(perf, cpuThreads());
  return { maxJobs: v.maxJobs, holdJobs: v.holdJobs, keepAwake: normalizePerf(perf).keepAwake };
}
/** Thread choices: 0 (automatic), the even numbers 2..cpu, and `current` when it is set and not among them. */
export function threadChoices(cpu: number, current: number): number[] {
  const out = [0];
  for (let n = 2; n <= cpu; n += 2) out.push(n);
  if (current > 0 && !out.includes(current)) out.push(current);
  return out.sort((a, b) => a - b);
}
// Where the page's settings are read: store/prefs.ts registers its store; nothing registered = DEFAULT_PERF.
let source: (() => unknown) | null = null;
/** Logical processors as the main process counts them (AppInfo.cpuThreads); 0 = not known yet. */
let cpuSet = 0;
export function setPerfSource(get: () => unknown): void {
  source = get;
}
export function setCpuThreads(n: number): void {
  if (Number.isInteger(n) && n > 0) cpuSet = n;
}
export function cpuThreads(): number {
  if (cpuSet) return cpuSet;
  try {
    const n = (globalThis as { navigator?: { hardwareConcurrency?: number } }).navigator?.hardwareConcurrency;
    if (typeof n === 'number' && n > 0) return n;
  } catch {
    // no navigator
  }
  return 2;
}
const current = (): unknown => {
  try {
    return source?.() ?? DEFAULT_PERF;
  } catch {
    return DEFAULT_PERF;
  }
};
export const currentLoad = (kind: LoadKind): LoadSpec | undefined => loadSpecFrom(current(), kind, cpuThreads());
export function loadArg(kind: LoadKind): [load?: LoadSpec] {
  const l = currentLoad(kind);
  return l ? [l] : [];
}
export function loadField(kind: LoadKind): { load?: LoadSpec } {
  const l = currentLoad(kind);
  return l ? { load: l } : {};
}
export const exportPace = (): number => perfValues(current(), cpuThreads()).paceFps;
