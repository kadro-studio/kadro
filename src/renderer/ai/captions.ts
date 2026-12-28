// Caption lines from Whisper's segments: a segment that repeats what was said at a seam of the windows
// transformers.js reads a long sound in is dropped, a segment too long for one caption is split where a sentence
// or a clause ends (else between words, or between characters in Chinese and Japanese), and each caption is
// wrapped into two lines. In a tall frame the lines are shorter (MAX_LINE_TALL).
import { ASR_CHUNK_SECONDS, ASR_STRIDE_SECONDS, type AsrChunk } from './protocol';

/** Units in a caption line: a wide character (Chinese, Japanese, Korean) counts two, any other one. */
export const MAX_LINE = 42;
/** The same in a tall frame (9:16): the letters are as large, the frame is narrower and has buttons at the right. */
export const MAX_LINE_TALL = 22;
/** A caption has at most two lines. */
export const MAX_CAPTION = 2 * MAX_LINE;
/** A caption longer than this (seconds) and wider than one line is split as well. */
export const MAX_CAPTION_SECONDS = 7;
/** A segment that starts more than this (seconds) before the previous caption ends overlaps it. */
const OVERLAP = 0.3;
/** At least this share of a seam segment's words said in the stretch both windows heard: a repeat… */
const REPEAT_SHARE = 0.8;
/** …if it has at least this many words (a short line such as «Дякую.» is never taken for one). */
const REPEAT_MIN_WORDS = 4;
/** The same words again within this gap (seconds): one caption for both. */
const SAME_GAP = 1;

/** Characters drawn twice as wide: Han, kana, Hangul, CJK punctuation and symbols, full-width forms. */
const WIDE = /[\u1100-\u115F\u2E80-\u303E\u3040-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA960-\uA97F\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF01-\uFF60\uFFE0-\uFFE6\u{20000}-\u{3FFFD}]/u;
/** Wide characters a line may break between without a space (Chinese, Japanese); Korean breaks at spaces. */
const CJ = /[\u2E80-\u303E\u3040-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF01-\uFF60\u{20000}-\u{3FFFD}]/u;
/** Never at the start of a line: closing punctuation and brackets, small kana, the long-vowel mark. */
const NO_START = /[、。，．・：；？！ー〜）」』】〕〉》｝］〙〗’”〟ゝゞヽヾぁぃぅぇぉっゃゅょゎゕゖァィゥェォッャュョヮヵヶ,.:;?!)\]}…‥%]/u;
/** Never at the end of a line: opening brackets and quotes. */
const NO_END = /[（「『【〔〈《｛［〘〖‘“〝(\[{]/u;
const SENTENCE = /[.!?…。！？]$/u;
const CLAUSE = /[,;:，、；：]$/u;
const CLOSERS = /[)\]}"'”’」』）】〕〉》｝］〙〗〟]+$/u;
const SPACE = /\s/u;
/** Katakana (a word in katakana is not broken), and hiragana before Han or katakana (where a Japanese phrase usually ends). */
const KATAKANA = /[\u30A0-\u30FF\u31F0-\u31FF\uFF66-\uFF9F]/u;
const HIRAGANA = /[\u3041-\u309F]/u;
const HAN_KATAKANA = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u30A0-\u30FF\u{20000}-\u{3FFFD}]/u;

type Kind = 'sentence' | 'clause' | 'phrase' | 'space' | 'char';
/** Cost of each kind of cut, plus how unequal the two parts are (0 equal … 1): splitting a segment. */
const SPLIT_COST: Record<Kind, number> = { sentence: 0, clause: 0.15, phrase: 0.3, space: 0.5, char: 0.5 };
/** The same for the line break inside one caption. */
const WRAP_COST: Record<Kind, number> = { sentence: 0, clause: 0, phrase: 0.1, space: 0.1, char: 0.25 };

/** Width of a text in line units (wide characters count two). */
export function textWidth(text: string): number {
  let w = 0;
  for (const ch of text) w += WIDE.test(ch) ? 2 : 1;
  return w;
}

interface Cut {
  left: string;
  right: string;
  kind: Kind;
}

function kindAfter(left: string, plain: Kind): Kind {
  const end = left.replace(CLOSERS, '');
  return SENTENCE.test(end) ? 'sentence' : CLAUSE.test(end) ? 'clause' : plain;
}

/**
 * Every place a text may be cut: at a run of spaces (they go), or between two characters where one is Chinese or
 * Japanese (not inside a katakana word, not before a closing or after an opening mark).
 */
function cuts(text: string): Cut[] {
  const ch = [...text];
  const out: Cut[] = [];
  for (let i = 1; i < ch.length; i++) {
    const a = ch[i - 1];
    const b = ch[i];
    if (SPACE.test(a)) continue;
    if (SPACE.test(b)) {
      const right = ch.slice(i).join('').trimStart();
      if (right) out.push({ left: ch.slice(0, i).join(''), right, kind: kindAfter(ch.slice(0, i).join(''), 'space') });
    } else if ((CJ.test(a) || CJ.test(b)) && !NO_START.test(b) && !NO_END.test(a) && !(KATAKANA.test(a) && KATAKANA.test(b))) {
      const left = ch.slice(0, i).join('');
      out.push({ left, right: ch.slice(i).join(''), kind: kindAfter(left, HIRAGANA.test(a) && HAN_KATAKANA.test(b) ? 'phrase' : 'char') });
    }
  }
  return out;
}

/**
 * The cheapest cut (the first of equal ones), or null when the text has none. With `fit`, only cuts that
 * leave both parts at most that wide count, as long as there is one.
 */
function bestCut(text: string, cost: Record<Kind, number>, fit = Infinity): Cut | null {
  const total = textWidth(text) || 1;
  let best: Cut | null = null;
  let bestCost = Infinity;
  const all = cuts(text);
  const fitting = all.filter((c) => textWidth(c.left) <= fit && textWidth(c.right) <= fit);
  for (const c of fitting.length ? fitting : all) {
    const k = cost[c.kind] + Math.abs(textWidth(c.left) - textWidth(c.right)) / total;
    if (k < bestCost) {
      bestCost = k;
      best = c;
    }
  }
  return best;
}

/** Text without wide characters: two lines cut at a space, as equal in their number of characters as they can be. */
function wrapSpaced(text: string): string {
  if (text.length <= MAX_LINE) return text;
  const words = text.split(/\s+/);
  let best = text;
  let bestDiff = Infinity;
  for (let i = 1; i < words.length; i++) {
    const a = words.slice(0, i).join(' ');
    const b = words.slice(i).join(' ');
    const diff = Math.abs(a.length - b.length);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = `${a}\n${b}`;
    }
  }
  return best;
}

/** Lines of at most `max` units, as few as possible and about equal; only a single longer word goes over. */
export function fitLines(text: string, max: number): string[] {
  const line = text.trim();
  const at = cuts(line).map((c) => ({ end: c.left.length, next: line.length - c.right.length }));
  const fill = (limit: number): string[] => {
    const out: string[] = [];
    let from = 0;
    while (textWidth(line.slice(from)) > limit) {
      const ahead = at.filter((c) => c.end > from);
      if (!ahead.length) break;
      let cut = ahead[0];
      for (const c of ahead) {
        if (textWidth(line.slice(from, c.end)) > limit) break;
        cut = c;
      }
      out.push(line.slice(from, cut.end));
      from = cut.next;
    }
    return [...out, line.slice(from)];
  };
  const most = fill(max);
  const widest = (l: string[]) => Math.max(...l.map(textWidth));
  for (let limit = Math.ceil(textWidth(line) / most.length); limit < max; limit++) {
    const l = fill(limit);
    if (l.length === most.length && widest(l) <= widest(most)) return l;
  }
  return most;
}

/**
 * Breaks a caption into at most two balanced lines; Chinese and Japanese between characters (never before a closing
 * mark). With `max` (units in a line, 42 by default) other than the default, into lines of at most that many units:
 * two for a caption splitCaption made with the same `max`.
 */
export function wrapCaption(text: string, max = MAX_LINE): string {
  if (max !== MAX_LINE) return fitLines(text, max).join('\n');
  if (!WIDE.test(text)) return wrapSpaced(text);
  if (textWidth(text) <= MAX_LINE) return text;
  const cut = bestCut(text, WRAP_COST, MAX_LINE);
  return cut ? `${cut.left}\n${cut.right}` : text;
}

/** Characters that take time to say (letters and digits). */
function spoken(s: string): number {
  let n = 0;
  for (const ch of s) if (/[\p{L}\p{N}]/u.test(ch)) n++;
  return n;
}

/**
 * A segment too long for one caption (over two lines, or over 7 s and over one line) in parts, cut where a
 * sentence or clause ends when that keeps the parts near equal, else between words (characters); each part
 * gets the share of the segment's time its share of the letters is. A line has at most `max` units (42 by default).
 */
export function splitCaption(c: AsrChunk, max = MAX_LINE): AsrChunk[] {
  const w = textWidth(c.text);
  const over = max === MAX_LINE ? w > MAX_CAPTION : fitLines(c.text, max).length > 2;
  if (!(over || (c.end - c.start > MAX_CAPTION_SECONDS && w > max))) return [c];
  const cut = bestCut(c.text, SPLIT_COST, max === MAX_LINE ? Infinity : 2 * max);
  if (!cut) return [c];
  const l = spoken(cut.left);
  const r = spoken(cut.right);
  const at = c.start + (c.end - c.start) * (l + r > 0 ? l / (l + r) : 0.5);
  return [...splitCaption({ text: cut.left, start: c.start, end: at }, max), ...splitCaption({ text: cut.right, start: at, end: c.end }, max)];
}

/** Words of a text for comparing: lower case, no punctuation; Chinese and Japanese as pairs of characters. */
function words(text: string): string[] {
  const out: string[] = [];
  for (const w of text.normalize('NFKC').toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (!w) continue;
    if (!CJ.test(w)) {
      out.push(w);
      continue;
    }
    const ch = [...w];
    if (ch.length === 1) out.push(w);
    for (let i = 1; i < ch.length; i++) out.push(ch[i - 1] + ch[i]);
  }
  return out;
}

/** Share of the words of `text` found among those of `others`. */
function coveredBy(text: string, others: string[]): number {
  const own = words(text);
  if (!own.length) return 1;
  const pool = new Set(others.flatMap(words));
  return own.filter((w) => pool.has(w)).length / own.length;
}

function sameWords(a: string, b: string): boolean {
  const x = words(a).join(' ');
  return x.length > 0 && x === words(b).join(' ');
}

/**
 * The seams of the windows transformers.js reads `seconds` of sound in (seconds of that sound). Window j covers
 * [j·step, j·step + CHUNK] with step = CHUNK − 2·STRIDE (0–30, 20–50, 40–70 … s); the seam between window j and
 * j + 1 is the middle of the stretch they share, CHUNK − STRIDE + j·step (25, 45, 65 … s), and exists when
 * window j + 1 does: when the sound is longer than j·step + CHUNK.
 */
export function windowSeams(seconds: number): number[] {
  const step = ASR_CHUNK_SECONDS - 2 * ASR_STRIDE_SECONDS;
  const out: number[] = [];
  if (!(step > 0) || !Number.isFinite(seconds)) return out;
  for (let j = 0; j * step + ASR_CHUNK_SECONDS < seconds; j++) out.push(ASR_CHUNK_SECONDS - ASR_STRIDE_SECONDS + j * step);
  return out;
}

/**
 * Whisper's segments without its repeats, in its order (`seconds`: how long the sound read was).
 * - The same words again right after a caption make it longer (a repeated line, or Whisper looping).
 * - transformers.js 4.3.1 leaves the last segment of a window open and joins it with the next window's words up to
 *   the seam, so the one segment that crosses a seam holds both windows' words. When they did not line up, it says
 *   again what the captions around it say. Such a segment is dropped when it has at least
 *   4 words and 80 % of them are said in the stretch both windows heard (seam ± STRIDE): in the captions kept
 *   before it that end in that stretch and in the segments after it that start in it. A segment that overlaps the
 *   caption before it is judged the same way (around its own times).
 * Anything else stays as it is.
 */
export function dropSeamRepeats(chunks: readonly AsrChunk[], seconds: number): AsrChunk[] {
  const seams = windowSeams(seconds);
  const out: AsrChunk[] = [];
  chunks.forEach((c, i) => {
    const prev = out[out.length - 1];
    if (prev && sameWords(prev.text, c.text) && c.start - prev.end <= SAME_GAP) {
      out[out.length - 1] = { ...prev, end: Math.max(prev.end, c.end) };
      return;
    }
    const seam = seams.find((s) => c.start < s && s <= c.end);
    const overlaps = !!prev && c.start >= prev.start && prev.end - c.start > OVERLAP;
    if (seam !== undefined || overlaps) {
      const from = (seam ?? c.start) - ASR_STRIDE_SECONDS;
      const to = (seam ?? c.end) + ASR_STRIDE_SECONDS;
      const heard = [...out.filter((k) => k.end > from), ...chunks.slice(i + 1).filter((n) => n.start < to)].map((x) => x.text);
      if (words(c.text).length >= REPEAT_MIN_WORDS && coveredBy(c.text, heard) >= REPEAT_SHARE) return;
    }
    out.push(c);
  });
  return out;
}

/**
 * The captions of Whisper's segments (seconds of the sound read, `seconds` long): repeats dropped, those too long for
 * two lines of `max` units (42 by default) split.
 */
export function captionLines(chunks: readonly AsrChunk[], seconds: number, max = MAX_LINE): AsrChunk[] {
  return dropSeamRepeats(chunks, seconds).flatMap((c) => splitCaption(c, max));
}
