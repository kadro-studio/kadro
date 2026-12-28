// What went wrong when a media file was read: one classifier for the beat search
// (store/beats.ts) and the export (engine/exporter.ts), and the short reason each
// problem is told with. Below, the same for the export's own file that could not be
// written, and ffmpeg's words as the export window can show them.
import type { SoundCut } from '../../shared/api';
import type { I18nKey } from '../i18n';
import type { MediaAsset } from './types';

/** Why a file could not be read: the file is not there, it has no sound, or it cannot be read. */
export type ReadProblem = 'notFound' | 'noSound' | 'unreadable';

/** The short reason of each problem ("file not found", "the file has no sound"…), said in the interface's language where it is shown. */
export const PROBLEM_TEXT = { notFound: 'beat.errNotFound', noSound: 'beat.errNoSound', unreadable: 'beat.errUnreadable' } as const satisfies Record<ReadProblem, I18nKey>;

/**
 * The name of the error a call to a media worker rejects with when the worker stopped before it
 * answered (engine/mediaWorker.ts): its file is not to blame, so it is not sorted as a read problem.
 */
export const WORKER_STOPPED = 'KadroWorkerStopped';

/**
 * Sorts a failed read by what ffmpeg, Node or the main process said: no such file
 * (or a path that is not a file of this computer: main/paths.ts
 * KADRO_NOT_LOCAL_FILE; or gone while it was read: main/render.ts KADRO_SOUND_GONE), a file with no sound stream (a picture, a video without
 * sound), anything else (damaged, a format ffmpeg does not know, no permission).
 */
export function problemOf(text: string): ReadProblem {
  // "spawn …ffmpeg.exe ENOENT" is the missing program, not the missing file.
  if (/No such file or directory|cannot find the (file|path)|KADRO_NOT_LOCAL_FILE|KADRO_SOUND_GONE/i.test(text) || (/\bENOENT\b/.test(text) && !/\bspawn\b/i.test(text))) return 'notFound';
  if (/does not contain any stream|matches no streams/i.test(text)) return 'noSound';
  return 'unreadable';
}

/**
 * What the main process tells by a code instead of words, for the user to read: the text of a `message` with one of the
 * codes below, and what the text names; null for any other message. The text is a whole sentence and stands alone.
 *   KADRO_BAD_CLIP_SPEED, KADRO_BAD_SOUND_SEGMENT   a clip's numbers cannot be right (main/render.ts)
 *   KADRO_TEMP_NO_SPACE|<folder>|<MB needed>|<MB free>, KADRO_TEMP_UNWRITABLE|<folder>|<reason>
 *                                                   the temp folder that a long mix and the sound of clips on a speed curve go through
 *                                                   (main/render.ts tempFailure)
 */
export function codedFailure(message: string): { key: I18nKey; params?: Record<string, string> } | null {
  if (message.includes('KADRO_BAD_CLIP_SPEED')) return { key: 'export.badSpeed' };
  if (message.includes('KADRO_BAD_SOUND_SEGMENT')) return { key: 'export.badSound' };
  const full = /KADRO_TEMP_NO_SPACE\|([^|]+)\|(\d+)\|(\d+)/.exec(message);
  if (full) return { key: 'export.tempNoSpace', params: { dir: full[1], need: full[2], free: full[3] } };
  const unwritable = /KADRO_TEMP_UNWRITABLE\|([^|]+)/.exec(message);
  if (unwritable) return { key: 'export.tempUnwritable', params: { dir: unwritable[1] } };
  return null;
}

/**
 * How a clip's decoder stopped in mid-clip, as main/render.ts decoderRead tells it (`message`): 'broke', it crashed or
 * was ended (KADRO_DECODER_BROKE); 'short', the file is damaged or incomplete and gives no more (KADRO_DECODER_SHORT).
 * Null for any other message.
 */
export function decoderBreak(message: string): 'broke' | 'short' | null {
  if (message.includes('KADRO_DECODER_BROKE')) return 'broke';
  return message.includes('KADRO_DECODER_SHORT') ? 'short' : null;
}

/**
 * The same for the sound of a clip on a speed curve, laid out before the encoder starts (main/render.ts mixSegments):
 * the file, and the second of the export at which its reading broke off (KADRO_SOUND_BROKE), or `gone` when it broke
 * off because the file is no longer there (KADRO_SOUND_GONE). Null for any other message.
 */
export function soundBroke(message: string): { path: string; at: number; gone: boolean } | null {
  const broke = /KADRO_SOUND_BROKE\|([^|]+)\|(\d+(?:\.\d+)?)/.exec(message);
  if (broke) return { path: broke[1], at: Number(broke[2]), gone: false };
  const gone = /KADRO_SOUND_GONE\|([^|]+)/.exec(message);
  return gone ? { path: gone[1], at: 0, gone: true } : null;
}

/** A file whose reading broke off in the middle of a clip: its name, the first timeline second without it, and what is missing. */
export interface ReadStop {
  what: 'picture' | 'sound';
  name: string;
  at: number;
  /** Its decoder crashed or was ended, for no known fault of the file (only the check before export goes on after that). */
  broke?: boolean;
}

/** The name of the file at `path` as the Media panel has it. */
export const fileNameOf = (path: string, media: MediaAsset[]): string => media.find((m) => m.path === path)?.name ?? path.split(/[\\/]/).pop() ?? path;

/** The clips on a speed curve whose sound broke off (`cuts`, in seconds from `start`): each file once, with its first time on the timeline. */
export function soundStops(cuts: SoundCut[] | undefined, start: number, media: MediaAsset[]): ReadStop[] {
  const first = new Map<string, number>();
  for (const c of cuts ?? []) first.set(c.path, Math.min(first.get(c.path) ?? Infinity, start + c.at));
  return [...first].map(([path, at]) => ({ what: 'sound', name: fileNameOf(path, media), at }));
}

/**
 * Why the export could not write its file: no folder for it (or a file where the folder should
 * be), no right to write there (or another program holds the file), a full disk, or anything else
 * (a name Windows does not allow, one of the export's own sound files, a disk gone).
 */
export type WriteProblem = 'noFolder' | 'noRights' | 'noSpace' | 'unwritable';

/** The short reason of each write problem, said in the interface's language where it is shown. */
export const WRITE_PROBLEM_TEXT = { noFolder: 'export.errNoFolder', noRights: 'export.errNoRights', noSpace: 'export.errNoSpace', unwritable: 'export.errUnwritable' } as const satisfies Record<WriteProblem, I18nKey>;

/**
 * Why the encoder could not write the export's file, by what ffmpeg said; null when that is not
 * about the file it writes. ffmpeg says so when it cannot open the file ("Error opening output
 * C:\…\a.mp4: Permission denied", "Output … same as Input #1"), and a disk that fills up shows
 * while it writes ("Error submitting a packet to the muxer: No space left on device"). The
 * reasons are ffmpeg's words for the system's error codes (its own table on Windows). A folder
 * of the file's name (main/render.ts KADRO_OUTPUT_IS_FOLDER, found before ffmpeg starts: it would
 * say only "Permission denied") is a name to change.
 */
export function writeProblemOf(text: string): WriteProblem | null {
  if (text.includes('KADRO_OUTPUT_IS_FOLDER')) return 'unwritable';
  const opening = /Error opening output|same as Input #\d/i.test(text);
  const writing = /packet to the muxer|Error muxing a packet|Error writing trailer|Error closing file|output file for shifting data/i.test(text);
  if (!opening && !writing) return null;
  if (/No space left on device|\bENOSPC\b/i.test(text)) return 'noSpace';
  if (/Permission denied|Operation not permitted|Read-only file system/i.test(text)) return 'noRights';
  if (/No such file or directory|Not a directory/i.test(text)) return 'noFolder';
  // While it writes, only a disk that cannot take the file more is the file's fault (not, say, the encoder's settings).
  if (opening || /File too large|I\/O error|Input\/output error/i.test(text)) return 'unwritable';
  return null;
}

/**
 * ffmpeg's last words as they can be shown: without the "[out#0/mp4 @ 000001e0fec61980]" before
 * them, each said once. Lines that only sum up the others ("Error opening output files: …",
 * "Conversion failed!", "Error opening output file C:\…\a.mp4." after a line that names the file
 * and why) go, and so do the ones that only follow from them ("Nothing was written into output
 * file …") while a line is left that says why.
 */
export function ffmpegWords(text: string): string {
  const lines = [...new Set(text.split(/\r?\n/).map((l) => l.replace(/^(\[[^\]\n]* @ (0x)?[0-9a-f]+\]\s*)+/i, '').trim()).filter(Boolean))];
  const summary = (l: string) => {
    if (/^Error opening (input|output) files: |^Conversion failed!?$/.test(l)) return true;
    const file = /^Error opening (?:input|output) file (.+)\.$/.exec(l)?.[1];
    return !!file && lines.some((o) => o !== l && o.includes(file));
  };
  const following = (l: string) => /^Nothing was written into output file\b|^Error while filtering: |^Terminating thread with return code|^Error sending frames to consumers|^Task finished with error code/.test(l);
  const said = lines.filter((l) => !summary(l));
  const why = said.filter((l) => !following(l));
  return (why.length ? why : said.length ? said : lines).slice(-4).join('\n');
}
