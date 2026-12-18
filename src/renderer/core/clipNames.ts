import { t } from '../i18n';
import { en, type I18nKey } from '../i18n/en';
import { ru } from '../i18n/ru';
import { uk } from '../i18n/uk';
import type { Clip, Project } from './types';

/**
 * The name a clip goes by in a tool's toast and in its name once processed: its name as the timeline
 * shows it. A clip without a name goes by its file, a smooth copy by the file it was made from: a
 * copy's own file is named by the cache (or is a work file), not by the user (AC2-tools#4).
 */
export function clipLabel(p: Project, clip: Clip): string {
  // A project file may hold a clip without a name (or not a text): as an empty one.
  if (typeof clip.name === 'string' && clip.name.trim()) return clip.name;
  const m = p.media.find((x) => x.id === clip.mediaId);
  const src = m?.smoothOf && p.media.find((x) => x.id === m.smoothOf?.media);
  return (src || m)?.name ?? '';
}

/**
 * A tool's tag as it ends a name, « (tag)», in the interface's language first, then in each of the
 * others: a name tagged before the language was switched still counts as tagged.
 */
function tagEndings(key: I18nKey, lower: boolean): string[] {
  const texts = [t(key), en[key], ru[key], uk[key]].filter((s): s is string => typeof s === 'string' && s.length > 0);
  return [...new Set(texts.map((s) => ` (${lower ? s.toLowerCase() : s})`))];
}

/**
 * A processed clip's name: `name` with the tag `key` names, «name (tag)», once: the tool run again keeps
 * one, also when it ran in another language of the interface.
 */
export function taggedName(name: string, key: I18nKey): string {
  return tagEndings(key, false).some((s) => name.endsWith(s)) ? name : `${name} (${t(key)})`;
}

/**
 * A reversed clip's name, «name (reverse)»; reversed again it plays forward, named «name» again, also when
 * it was reversed in another language of the interface.
 */
export function reversedName(name: string): string {
  const s = tagEndings('tool.reverse', true).find((x) => name.endsWith(x) && name.length > x.length);
  return s ? name.slice(0, -s.length) : `${name} (${t('tool.reverse').toLowerCase()})`;
}
