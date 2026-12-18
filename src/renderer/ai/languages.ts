// Languages of automatic subtitles: the device's language as the default of every run, the names in the
// interface language, the common ones first.
import { api } from '../api';
import { t, useLang, type I18nKey } from '../i18n';
import { WHISPER_LANGUAGES } from './protocol';

/** The language of a run when the device names none that Whisper knows. */
export const FALLBACK_ASR_LANGUAGE = 'english';

/**
 * The first group of the language list: the languages Whisper knows best (its table is ordered by how
 * much speech it learned from) and the ones Kadro's users speak most. The device's language joins them.
 */
export const COMMON_ASR_LANGUAGES: readonly string[] = [
  'english', 'chinese', 'german', 'spanish', 'russian', 'korean', 'french', 'japanese', 'portuguese', 'turkish',
  'polish', 'dutch', 'arabic', 'italian', 'indonesian', 'hindi', 'vietnamese', 'ukrainian',
];

const NAME_OF = new Map<string, string>(WHISPER_LANGUAGES.map(([code, name]) => [code, name]));
const CODE_OF = new Map<string, string>(WHISPER_LANGUAGES.map(([code, name]) => [name, code]));
/** Other names transformers.js takes for a language (common_whisper.js). */
const ALIASES: Record<string, string> = {
  burmese: 'myanmar', valencian: 'catalan', flemish: 'dutch', haitian: 'haitian creole', letzeburgesch: 'luxembourgish',
  pushto: 'pashto', panjabi: 'punjabi', moldavian: 'romanian', moldovan: 'romanian', sinhalese: 'sinhala', castilian: 'spanish',
};
/** BCP 47 primary subtags of a Whisper language under another code (old, macro- or ISO 639-2 codes). */
const TAG_CODES: Record<string, string> = { nb: 'no', iw: 'he', in: 'id', ji: 'yi', jv: 'jw', fil: 'tl', yue: 'zh', cmn: 'zh', mo: 'ro' };
/** Whisper codes ICU knows under another one: Javanese is 'jv' in ISO 639-1. */
const ICU_CODES: Record<string, string> = { jw: 'jv' };

/** The Whisper language of one BCP 47 tag ('zh-Hans-CN' → 'chinese'), or null. */
function tagLanguage(tag: unknown): string | null {
  if (typeof tag !== 'string') return null;
  const primary = tag.trim().toLowerCase().split(/[-_]/)[0];
  return NAME_OF.get(TAG_CODES[primary] ?? primary) ?? null;
}

/** The language of the device: the first of its preferred languages (most preferred first) Whisper knows, else English. */
export function deviceAsrLanguage(tags: readonly string[]): string {
  for (const tag of tags) {
    const name = tagLanguage(tag);
    if (name) return name;
  }
  return FALLBACK_ASR_LANGUAGE;
}

/**
 * The language a run uses. A Whisper name ('japanese'), code ('ja', '<|ja|>'), alias ('castilian') or tag
 * ('pt-BR') as given; nothing, 'auto' (the removed «Detect automatically») or anything else: the device's language.
 */
export function resolveAsrLanguage(language: string | null | undefined, tags: readonly string[]): string {
  const s = typeof language === 'string' ? language.trim().toLowerCase().replace(/^<\|(.+)\|>$/, '$1') : '';
  if (CODE_OF.has(s)) return s;
  return ALIASES[s] ?? tagLanguage(s) ?? deviceAsrLanguage(tags);
}

const namers = new Map<string, Intl.DisplayNames | null>();
function namer(lang: string): Intl.DisplayNames | null {
  if (!namers.has(lang)) {
    let n: Intl.DisplayNames | null = null;
    try {
      n = new Intl.DisplayNames([lang], { type: 'language', fallback: 'none' });
    } catch {
      n = null;
    }
    namers.set(lang, n);
  }
  return namers.get(lang) ?? null;
}

/**
 * A language's name in the interface language, with a capital letter: «Китайська», «Китайский», «Chinese».
 * From ICU; Electron 45's ICU names neither Tibetan nor Bashkir: those come from ai.lang.bo and ai.lang.ba.
 */
export function asrLanguageName(name: string): string {
  const lang = useLang.getState().lang;
  const code = CODE_OF.get(name) ?? name;
  let shown: string | undefined;
  try {
    shown = namer(lang)?.of(ICU_CODES[code] ?? code);
  } catch {
    shown = undefined;
  }
  if (!shown) {
    const key = `ai.lang.${code}` as I18nKey;
    const own = t(key);
    shown = own !== key ? own : name;
  }
  return shown.charAt(0).toLocaleUpperCase(lang) + shown.slice(1);
}

export interface AsrLanguageOption {
  /** The Whisper name, passed to the run. */
  id: string;
  label: string;
}

/**
 * Every language of the list, in two groups, each in the interface language's alphabetical order: the
 * common languages with `extra` (the device's language), then all the others. Each language once.
 */
export function asrLanguageOptions(extra: readonly string[] = []): { common: AsrLanguageOption[]; other: AsrLanguageOption[] } {
  const lang = useLang.getState().lang;
  const first = new Set([...COMMON_ASR_LANGUAGES, ...extra.filter((x) => CODE_OF.has(x))]);
  const all = WHISPER_LANGUAGES.map(([, id]) => ({ id, label: asrLanguageName(id) }));
  const order = (a: AsrLanguageOption, b: AsrLanguageOption) => a.label.localeCompare(b.label, lang);
  return { common: all.filter((o) => first.has(o.id)).sort(order), other: all.filter((o) => !first.has(o.id)).sort(order) };
}

let system: readonly string[] | null = null;

function browserLanguages(): string[] {
  const n = typeof navigator === 'undefined' ? undefined : navigator;
  if (n?.languages?.length) return [...n.languages];
  return n?.language ? [n.language] : [];
}

/** The device's preferred languages: the system's list once loadSystemLanguages has it, before that the browser's. */
export function systemLanguages(): readonly string[] {
  return system ?? browserLanguages();
}

/**
 * Asks the main process for the system's preferred languages (Windows' display languages, most preferred
 * first) and keeps them. No answer, an empty one or a failure: the browser's languages (navigator.languages).
 */
export async function loadSystemLanguages(): Promise<readonly string[]> {
  try {
    const list: unknown = await api.systemLanguages();
    if (Array.isArray(list)) {
      const tags = list.filter((x): x is string => typeof x === 'string' && x.length > 0);
      if (tags.length) system = tags;
    }
  } catch {
    // an older main process, or none answering (the browser's languages stay)
  }
  return systemLanguages();
}
