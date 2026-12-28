// Safe-zones overlay state. Kept in memory only: every start is «off».
import { create } from 'zustand';
import type { t as translate } from '../i18n';

export type ZonePlatform = 'tiktok' | 'reels' | 'shorts';
export type ZoneChoice = 'off' | ZonePlatform;
/**
 * Covered share of the frame on each side. Numbers for 1080x1920, as fractions: Reels from the Facebook ads guide
 * (Instagram Reels, image), Shorts from Google Ads help (answer 13547298), TikTok's is made of those two (see approx).
 */
export interface Zone {
  top: number;
  bottom: number;
  left: number;
  right: number;
  /** TikTok publishes no numbers as text: its zone is the union of the other two. */
  approx: boolean;
}
export const ZONES: Record<ZonePlatform, Zone> = {
  tiktok: { top: 0.15, bottom: 0.35, left: 0.06, right: 0.178, approx: true },
  reels: { top: 269 / 1920, bottom: 672 / 1920, left: 65 / 1080, right: 65 / 1080, approx: false },
  shorts: { top: 288 / 1920, bottom: 672 / 1920, left: 48 / 1080, right: 192 / 1080, approx: false },
};
export const ZONE_ORDER: ZoneChoice[] = ['off', 'tiktok', 'reels', 'shorts'];

/**
 * The name a zone is shown by: an approximate zone carries the mark («TikTok (approx.)»). The caller passes its `t`
 * (i18n is imported as a type only, so this file still loads without a browser, as the precheck's unit check needs).
 */
export function zoneName(p: ZonePlatform, t: typeof translate): string {
  const name = t(`zones.${p}` as const);
  return ZONES[p].approx ? t('zones.approx', { name }) : name;
}

export const useSafeZones = create<{ platform: ZoneChoice }>(() => ({ platform: 'off' }));

/** Pure: the platform after one step of the cycle off -> TikTok -> Reels -> Shorts -> off. */
export function nextZone(cur: ZoneChoice): ZoneChoice {
  return ZONE_ORDER[(ZONE_ORDER.indexOf(cur) + 1) % ZONE_ORDER.length];
}

/** Pure: whether a project of this size is 9:16 (a 1 % tolerance covers 1080x1920, 720x1280, 1088x1920 and so on). */
export function isVertical916(width: number, height: number): boolean {
  return height > 0 && Math.abs(width / height - 9 / 16) < (9 / 16) * 0.01;
}

/** Pure: 9:16 or narrower (a tall phone screen): the frames the three platforms show over the whole screen. */
export function isTallFrame(width: number, height: number): boolean {
  return isVertical916(width, height) || width / height < 9 / 16;
}

/** The part of the height covered at the bottom, the largest of the three platforms. */
const COVERED_BOTTOM = Math.max(...Object.values(ZONES).map((z) => z.bottom));

/**
 * Pure: a subtitle's offset from the frame centre (project px) in a tall frame. The block's lower edge stands half a
 * line above the part the platforms cover, whatever the number of lines, so a line added by hand (the block grows
 * from its centre) still ends above it.
 */
export function captionOffset(s: { fontSize: number; lineHeight: number; backgroundPadding: number }, lines: number, height: number): number {
  const line = s.fontSize * s.lineHeight;
  const half = (lines * line) / 2 + s.backgroundPadding + 4; // 4: the margin engine/text.ts adds round the box
  return Math.floor(height / 2 - COVERED_BOTTOM * height - line / 2 - half);
}

export function setSafeZone(p: ZoneChoice): void {
  useSafeZones.setState({ platform: p });
}
export const cycleSafeZone = (): ZoneChoice => {
  const n = nextZone(useSafeZones.getState().platform);
  setSafeZone(n);
  return n;
};
/** The platform's own command: choosing the active one again turns the overlay off. */
export const pickSafeZone = (p: ZonePlatform): ZoneChoice => {
  const n = useSafeZones.getState().platform === p ? 'off' : p;
  setSafeZone(n);
  return n;
};
