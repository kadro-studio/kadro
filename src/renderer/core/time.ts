import type { Lang } from '../i18n';
import type { I18nKey } from '../i18n/en';

export const EPS = 1e-6;

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function snapToFrame(t: number, fps: number): number {
  return Math.round(t * fps) / fps;
}

export function frameDuration(fps: number): number {
  return 1 / fps;
}

function pad(n: number, w = 2): string {
  return String(n).padStart(w, '0');
}

/** HH:MM:SS:FF */
export function formatTimecode(t: number, fps: number): string {
  const totalFrames = Math.max(0, Math.round(t * fps));
  const fpsInt = Math.round(fps);
  const frames = totalFrames % fpsInt;
  const totalSeconds = Math.floor(totalFrames / fpsInt);
  const s = totalSeconds % 60;
  const m = Math.floor(totalSeconds / 60) % 60;
  const h = Math.floor(totalSeconds / 3600);
  return `${pad(h)}:${pad(m)}:${pad(s)}:${pad(frames)}`;
}

/** m:ss or h:mm:ss */
export function formatDuration(t: number): string {
  const total = Math.max(0, Math.round(t));
  const s = total % 60;
  const m = Math.floor(total / 60) % 60;
  const h = Math.floor(total / 3600);
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/** Ruler label: shows frames only when zoomed in far enough to need them. */
export function formatRuler(t: number, fps: number, withFrames: boolean): string {
  const fpsInt = Math.round(fps);
  const totalFrames = Math.round(t * fps);
  const sec = Math.floor(totalFrames / fpsInt);
  const f = totalFrames % fpsInt;
  const s = sec % 60;
  const m = Math.floor(sec / 60);
  const base = `${m}:${pad(s)}`;
  return withFrames && f !== 0 ? `${base}:${pad(f)}` : base;
}

/** Parses "HH:MM:SS:FF", "MM:SS", "SS.s" etc. Returns null when invalid. */
export function parseTimecode(text: string, fps: number): number | null {
  const s = text.trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  const parts = s.split(':').map((p) => Number(p));
  if (parts.some((p) => !Number.isFinite(p) || p < 0)) return null;
  if (parts.length === 4) return parts[0] * 3600 + parts[1] * 60 + parts[2] + parts[3] / fps;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return null;
}

/**
 * A file size: "512 B", "3.2 MB", "45 MB". Given the interface's t (i18n), the units and the
 * decimal mark are its language's (Ukrainian «3,2 МБ», the words of Preferences > Storage);
 * without it, English as above.
 */
export function formatBytes(n: number, t?: (key: I18nKey, params?: Record<string, string | number>) => string): string {
  const say = (unit: 'b' | 'kb' | 'mb' | 'gb' | 'tb', x: string) =>
    t ? t(`storage.${unit}`, { n: x.replace('.', t('storage.decimalMark')) }) : `${x} ${unit === 'b' ? 'B' : unit.toUpperCase()}`;
  if (n < 1024) return say('b', String(n));
  const units = ['kb', 'mb', 'gb', 'tb'] as const;
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return say(units[i], v.toFixed(v < 10 ? 1 : 0));
}

/**
 * A number with a decimal point in every interface language («29.97»), like the speed labels and messages beside
 * it, no digit grouping: up to maxDigits decimals and at least minDigits (number boxes pass both, to keep «1.20»).
 * The language changes nothing here; callers still pass it.
 */
export function formatNumber(v: number, _lang: Lang, maxDigits = 2, minDigits = 0): string {
  return new Intl.NumberFormat('en-US', {
    minimumFractionDigits: minDigits,
    maximumFractionDigits: maxDigits,
    useGrouping: false,
  }).format(v);
}
