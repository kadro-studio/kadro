// User preferences, persisted in localStorage (not part of projects).
import { create } from 'zustand';
import type { AppInfo, EncoderChoice, PerfSettings } from '../../shared/api';
import { applyTheme, DEFAULT_THEME, type ThemePrefs } from './theme';
import { DEFAULT_PERF, normalizePerf, perfValues, cpuThreads, setCpuThreads, perfSettingsFrom, setPerfSource, type PerfMode, type PerfPrefs, type PerfValues } from './perf';

export interface RecentProject {
  path: string;
  name: string;
  openedAt: number;
}

export interface Prefs {
  /** Create 1080p editing proxies for media above 1080p automatically. */
  autoProxy: boolean;
  /** Preview from proxies when they exist (export always uses originals). */
  useProxies: boolean;
  encoder: EncoderChoice;
  /** Minutes between autosaves; 0 disables. */
  autosaveMinutes: number;
  /** Show the scopes panel next to the preview. */
  showScopes: boolean;
  theme: ThemePrefs;
  /** Free API keys for optional library sources. */
  libraryKeys: { pexels?: string; pixabay?: string; shadertoy?: string };
  /** Seconds for photos, titles and elements added to the timeline. */
  stillDuration: number;
  /** A video's sound goes to an audio track as a linked clip (like Vegas). */
  splitAudio: boolean;
  /** Scroll the timeline to keep the playhead in view during playback. */
  followPlayhead: boolean;
  /** Playback starts over at the end (of the in/out range when it is set). */
  loopPlayback: boolean;
  /** Look for a new release on start (the installed version downloads it in the background). */
  autoUpdate: boolean;
  /** Frame of new projects: 'auto' (the first video decides) or 'WxH'. */
  newProjectFormat: string;
  newProjectFps: number;
  /** Beginner mode: professional tools (curves, masks, keyframes, trim tools…) are hidden. */
  simpleMode: boolean;
  /** The edition of Simple mode this person knows (2: with the menus for rarely used tools). Below it, a card says once what has moved. */
  simpleSeen: number;
  /** The welcome screen has been answered. */
  onboarded: boolean;
  showHints: boolean;
  /** Media panel on the right, the inspector on the left. */
  layoutMirror: boolean;
  /** Timeline toolbar buttons the user has hidden ('tool:razor', 'zoom'…). */
  hiddenToolbar: string[];
  /** Side tabs the user has hidden. */
  hiddenTabs: string[];
  /** Mouse wheel over the timeline: scroll the tracks, zoom, or move along the time. */
  timelineWheel: 'scroll' | 'zoom' | 'time';
  /** Picture strips and sound waves on timeline clips (off is lighter on slow computers). */
  clipThumbs: boolean;
  clipWaves: boolean;
  /** Reopen the last project on start. */
  openLastProject: boolean;
  /** Seconds for a newly added transition. */
  transitionDuration: number;
  /** Clips, the playhead and markers also snap to the beats of the music. */
  snapBeats: boolean;
  /** Editing a speed curve keeps the clip's length (the part of the source shown changes instead). */
  speedKeepLength: boolean;
  /** Version that last ran, to say once what is new after an update. */
  seenVersion: string;
  /** User keyboard shortcuts: command id -> combos (see keymap.ts). */
  keymap: Record<string, string[]>;
  /** Saved and installed appearance themes. */
  myThemes: { id: string; name: string; theme: ThemePrefs }[];
  recent: RecentProject[];
  /** Settings → Performance: how hard exports and media tools may push the computer. */
  perf: PerfPrefs;
}

const KEY = 'vr.prefs';

const DEFAULTS: Prefs = {
  autoProxy: true,
  useProxies: true,
  encoder: 'auto',
  autosaveMinutes: 2,
  showScopes: false,
  theme: DEFAULT_THEME,
  libraryKeys: {},
  stillDuration: 5,
  splitAudio: true,
  followPlayhead: true,
  loopPlayback: false,
  autoUpdate: true,
  newProjectFormat: 'auto',
  newProjectFps: 30,
  simpleMode: false,
  simpleSeen: 2,
  onboarded: false,
  showHints: true,
  layoutMirror: false,
  hiddenToolbar: [],
  hiddenTabs: [],
  timelineWheel: 'scroll',
  clipThumbs: true,
  clipWaves: true,
  openLastProject: false,
  transitionDuration: 0.6,
  snapBeats: true,
  speedKeepLength: false,
  seenVersion: '',
  keymap: {},
  myThemes: [],
  recent: [],
  perf: DEFAULT_PERF,
};

function load(): Prefs {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<Prefs> | null;
    if (raw && raw.showHints === undefined) raw.showHints = !raw.onboarded;
    // Saved by a version without this field: someone who has Simple mode on knows its first edition.
    if (raw && raw.simpleSeen === undefined) raw.simpleSeen = raw.simpleMode ? 1 : 2;
    return { ...DEFAULTS, ...(raw ?? {}), theme: { ...DEFAULTS.theme, ...(raw?.theme ?? {}) }, perf: normalizePerf(raw?.perf) };
  } catch {
    return { ...DEFAULTS };
  }
}

export const usePrefs = create<Prefs>(() => load());
setPerfSource(() => usePrefs.getState().perf);

usePrefs.subscribe((p, prev) => {
  if (p.theme !== prev.theme) applyTheme(p.theme);
  try {
    localStorage.setItem(KEY, JSON.stringify(p));
  } catch {
    // storage unavailable
  }
});

export function setPrefs(patch: Partial<Prefs>): void {
  usePrefs.setState(patch);
}

const MAX_RECENT = 10;

export function rememberRecent(path: string, name: string): void {
  const rest = usePrefs.getState().recent.filter((r) => r.path.toLowerCase() !== path.toLowerCase());
  setPrefs({ recent: [{ path, name, openedAt: Date.now() }, ...rest].slice(0, MAX_RECENT) });
}

export function forgetRecent(path: string): void {
  setPrefs({ recent: usePrefs.getState().recent.filter((r) => r.path !== path) });
}

export function setTheme(patch: Partial<ThemePrefs>): void {
  usePrefs.setState((p) => ({ theme: { ...p.theme, ...patch } }));
}

/** Settings → Performance: one of the named modes (the advanced values stored for Custom stay). */
export function setPerfMode(mode: Exclude<PerfMode, 'custom'>): void {
  usePrefs.setState((p) => ({ perf: { ...p.perf, mode } }));
}
/** One advanced option changed: the mode becomes Custom, starting from the values in force. */
export function setPerfOption(patch: Partial<PerfValues>): void {
  usePrefs.setState((p) => ({ perf: { ...p.perf, ...perfValues(p.perf, cpuThreads()), ...patch, mode: 'custom' } }));
}
/** Keep the computer awake during an export; the mode stays. */
export function setKeepAwake(on: boolean): void {
  usePrefs.setState((p) => ({ perf: { ...p.perf, keepAwake: on } }));
}
/**
 * Keeps the main process's part of Settings → Performance (job limits, keeping awake) in step with the prefs:
 * sent at once and on every change, and the processor count asked once. App.tsx starts it with `api`.
 */
export function startPerfSync(target: { perfSet(s: PerfSettings): Promise<void>; appInfo(): Promise<AppInfo> }): () => void {
  let last = '';
  const send = (perf: unknown) => {
    const s = perfSettingsFrom(perf);
    const json = JSON.stringify(s);
    if (json === last) return;
    last = json;
    void target.perfSet(s).catch(() => undefined);
  };
  send(usePrefs.getState().perf);
  void target.appInfo().then((i) => setCpuThreads(i.cpuThreads)).catch(() => undefined);
  return usePrefs.subscribe((p, prev) => {
    if (p.perf !== prev.perf) send(p.perf);
  });
}
