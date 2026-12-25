// The «Weak PC» switch (batch B, B5): turns the existing light settings on together and gives back the user's own
// values when it is turned off. Its state lives here, not in prefs.ts (design-b5.md). Only existing setters are used.
import { create } from 'zustand';
import { makeEditingProxies } from './media';
import { setPerfMode, setPrefs, usePrefs } from './prefs';

/** The prefs the switch sets, with the light value of each. */
export const LIGHT = { autoProxy: true, useProxies: true, clipThumbs: false, clipWaves: false } as const;
type Field = keyof typeof LIGHT;
const FIELDS = Object.keys(LIGHT) as Field[];
/** The export mode the switch sets (only from 'fast'); 'balanced' keeps the files byte for byte. */
export const LIGHT_MODE = 'balanced';

/** Previous values of the fields the switch changed; `mode` is set when it moved the export mode off 'fast'. */
export interface WeakSaved {
  autoProxy?: boolean;
  useProxies?: boolean;
  clipThumbs?: boolean;
  clipWaves?: boolean;
  mode?: 'fast';
}
interface WeakState {
  on: boolean;
  saved: WeakSaved;
}

const KEY = 'vr.weakpc';

export function normalizeWeak(raw: unknown): WeakState {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const s = o.saved && typeof o.saved === 'object' ? (o.saved as Record<string, unknown>) : {};
  const saved: WeakSaved = {};
  for (const f of FIELDS) if (typeof s[f] === 'boolean') saved[f] = s[f] as boolean;
  if (s.mode === 'fast') saved.mode = 'fast';
  const on = o.on === true;
  return { on, saved: on ? saved : {} };
}

function load(): WeakState {
  try {
    return normalizeWeak(JSON.parse(localStorage.getItem(KEY) ?? 'null'));
  } catch {
    return { on: false, saved: {} };
  }
}

export const useWeakPc = create<WeakState>(() => load());
useWeakPc.subscribe((s) => {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    // storage unavailable
  }
});

/** Pure: what turning on does to these values: the patch to apply and what to remember. */
export function planOn(cur: Record<Field, boolean>, mode: string): { patch: Partial<Record<Field, boolean>>; saved: WeakSaved; setMode: boolean } {
  const patch: Partial<Record<Field, boolean>> = {};
  const saved: WeakSaved = {};
  for (const f of FIELDS) {
    if (cur[f] !== LIGHT[f]) {
      saved[f] = cur[f];
      patch[f] = LIGHT[f];
    }
  }
  const setMode = mode === 'fast';
  if (setMode) saved.mode = 'fast';
  return { patch, saved, setMode };
}

/** Pure: what turning off gives back. A value the user changed meanwhile (no longer the light one) is kept. */
export function planOff(cur: Record<Field, boolean>, mode: string, saved: WeakSaved): { patch: Partial<Record<Field, boolean>>; restoreMode: boolean } {
  const patch: Partial<Record<Field, boolean>> = {};
  for (const f of FIELDS) {
    const old = saved[f];
    if (old !== undefined && cur[f] === LIGHT[f]) patch[f] = old;
  }
  return { patch, restoreMode: saved.mode === 'fast' && mode === LIGHT_MODE };
}

const fieldsOf = (): Record<Field, boolean> => {
  const p = usePrefs.getState();
  return { autoProxy: p.autoProxy, useProxies: p.useProxies, clipThumbs: p.clipThumbs, clipWaves: p.clipWaves };
};

export function setWeakPc(on: boolean): void {
  const st = useWeakPc.getState();
  if (on === st.on) return;
  if (on) {
    const plan = planOn(fieldsOf(), usePrefs.getState().perf.mode);
    if (Object.keys(plan.patch).length) setPrefs(plan.patch);
    if (plan.setMode) setPerfMode(LIGHT_MODE);
    useWeakPc.setState({ on: true, saved: plan.saved });
    // A video that was opened while automatic proxies were off has none yet, and the switch's texts promise it one.
    if (plan.patch.autoProxy) makeEditingProxies();
  } else {
    const plan = planOff(fieldsOf(), usePrefs.getState().perf.mode, st.saved);
    if (Object.keys(plan.patch).length) setPrefs(plan.patch);
    if (plan.restoreMode) setPerfMode('fast');
    useWeakPc.setState({ on: false, saved: {} });
  }
}

export const toggleWeakPc = (): void => setWeakPc(!useWeakPc.getState().on);
