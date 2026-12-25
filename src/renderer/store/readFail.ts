// A step that read a media file and failed (a preview proxy, an import, a tool), said in a few words
// as the beat search says it, naming the file or clip; what ffmpeg or the system said goes to the
// console. Its own lines ("[graph_0_in_0_0 @ 0x…] Error applying generic filter options.") mean
// nothing to the user (AP-beat#3, round 2e). A step that writes a copy (a proxy, a tool) may fail on
// that copy or in its encoder instead: said as such, not as a damaged file (round 2e review).
import { codedFailure, PROBLEM_TEXT, problemOf, WORKER_STOPPED, writeProblemOf } from '../core/readProblem';
import { t, type I18nKey } from '../i18n';
import { en } from '../i18n/en';
import { ru } from '../i18n/ru';
import { uk } from '../i18n/uk';

/**
 * ffmpeg's words for a file it could not open or decode (its input's own lines are marked "[in#0 …]",
 * "[vist#0:0/h264 …]", "[aist#0:0/mp3 …]"): the file's fault, whatever else it said after it.
 */
const INPUT = /Error opening input|Invalid data found when processing input|Decode error|Decoding error|Error while decoding|to decoder|for decoding|Error during demuxing|from demuxer|moov atom not found|could not find codec parameters|Failed to find two consecutive|Header missing|\[(in#|[av]ist#)/i;

/**
 * ffmpeg's words for an encoder that would not start or stopped (a GPU encoder's limit on the size of
 * a frame, settings it refuses, a driver too old for it), and the system's for an ffmpeg that could
 * not be started: no fault of the file read. Looked for without the "[vost#0:0/h264_nvenc @ …]"
 * before a line, which names the encoder whatever the line says; whole words, as the browser calls
 * a picture it cannot decode an "EncodingError".
 */
const ENCODER = /\bencoder\b|\bencoding\b|InitializeEncoder|EncodeSession|\bnvenc\b|No capable devices|not supported by the device|\bspawn\b/i;

/** The short reason of what ffmpeg or the system said (`raw`) when a step that read a file, and may write a copy of it, failed. */
function reasonKey(raw: string): I18nKey {
  // The neural noise clean-up's model is not where Kadro was installed (main/media.ts RNNOISE_MISSING): no fault of the file.
  if (raw.includes('KADRO_RNNOISE_MISSING')) return 'enh.errModelMissing';
  if (raw.includes('KADRO_RNNOISE_UNRELIABLE')) return 'enh.errUnreliable';
  if (/No space left on device|\bENOSPC\b/i.test(raw)) return 'export.errNoSpace';
  const problem = problemOf(raw);
  // The file read first: ffmpeg could not open or decode it, or found no sound in it; what it then says of its
  // output ("Output file does not contain any stream", "Error opening output files: Invalid argument") follows from
  // that. A file it could not decode is damaged, even where it then found nothing to take from it.
  if (INPUT.test(raw)) return PROBLEM_TEXT[problem === 'noSound' ? 'unreadable' : problem];
  if (problem === 'noSound') return PROBLEM_TEXT.noSound;
  // The copy it writes (core/readProblem.ts writeProblemOf: ffmpeg could not open or finish its file), unless
  // ffmpeg refused only what it was asked ("Invalid argument").
  const write = writeProblemOf(raw);
  if (write === 'noRights') return 'export.errNoRights';
  if (write && !(write === 'unwritable' && /Invalid argument/i.test(raw))) return 'toast.errCopy';
  if (problem === 'unreadable' && ENCODER.test(raw.replace(/\[[^\]\n]* @ (0x)?[0-9a-f]+\]/gi, ''))) return 'toast.errEncoder';
  return PROBLEM_TEXT[problem];
}

/** That reason in words; for a failure the main process tells by a code, the code's own text and nothing else. */
function reasonText(raw: string): string {
  const coded = codedFailure(raw);
  return coded ? t(coded.key, coded.params) : t(reasonKey(raw));
}

/**
 * The Media panel's tooltip on «Формат не підтримується» for what ffmpeg said when the file's preview
 * could not be made (its runtime error, kept as ffmpeg said it), worded when shown, as a sentence:
 * «Файл пошкоджений або не відкривається» (round 2e review, e-beat-3). A path that is not a file of
 * this computer was put in words there already (store/media.ts errText, in the language of then).
 */
export function failReasonTitle(raw: string): string {
  if ([en, ru, uk].some((d) => raw.includes(d['media.notLocal']))) return t('media.notLocal');
  const s = reasonText(raw);
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * Why a step that read a media file failed, in a few words: "file not found", "the file has no
 * sound", "the file is damaged or cannot be opened" (core/readProblem.ts problemOf, as the beat
 * search sorts it; a path that is not a file of this computer is not found there); for a step that
 * writes a copy (a proxy, a tool), a full disk, no right to write it, its copy that could not be
 * written, or its encoder that stopped (a GPU encoder's limit). What ffmpeg or the system said goes
 * to the console as "Kadro: <what>: …".
 */
export function readFailReason(e: unknown, what: string): string {
  const raw = (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  console.warn(`Kadro: ${what}: ${raw}`);
  return reasonText(raw);
}

/**
 * The toast of a tool that read the file of the clip shown as `name` and failed (reverse, boomerang,
 * stabilise, smooth slow motion, denoise, freeze frame, cut at shot changes, pauses, loudness, the AI
 * subtitles and background removal): «Не вдалося обробити clip.mp4: файл пошкоджений або не відкривається».
 */
export function toolFailText(e: unknown, name: string): string {
  return t('toast.toolFailed', { name, reason: readFailReason(e, `could not process ${name}`) });
}

/**
 * `p`, a call to ffmpeg through the main process or the media worker for the clip shown as `name`,
 * failing with toolFailText's words. A media worker that stopped (its error is in words already) and
 * a cancel pass as they are.
 */
export function asTool<T>(p: Promise<T>, name: string): Promise<T> {
  return p.catch((e: unknown) => {
    if (e instanceof Error && (e.name === WORKER_STOPPED || e.message === 'cancelled')) throw e;
    throw new Error(toolFailText(e, name));
  });
}
