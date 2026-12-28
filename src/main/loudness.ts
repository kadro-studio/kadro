// What ffmpeg's loudness and silence filters print, read back (a type import only: the pre-export check's unit check
// runs this file in plain Node). Shared by measureLoudness (media.ts) and the pre-export check's sound pass (render.ts).
import type { Loudness } from '../shared/api';

/** The colours ffmpeg puts into its log when the user's environment asks for them (AV_LOG_FORCE_COLOR), also before the "[". */
const LOG_COLOURS = /\x1b\[[0-9;]*m/g;

/**
 * The lines of ffmpeg's log that a filter of a graph wrote ("[Parsed_astats_2 @ 0x…] Number of samples: 96000"), in
 * order; `filter` is its name, or several as "a|b". `rest` is the log from after the line's "[…] " on, without
 * colours. The log also holds the media file's own tags, before every report: a title or a comment never starts a
 * line, but a language tag with a line break in it can, so of several lines the last is the one to trust.
 */
export function filterLines(log: string, filter: string): { filter: string; rest: string }[] {
  const plain = log.replace(LOG_COLOURS, '');
  const line = new RegExp(`(?<=^|[\\r\\n])\\[Parsed_(${filter})_\\d+ @ [^\\]\\r\\n]*\\] ?`, 'g');
  return [...plain.matchAll(line)].map((m) => ({ filter: m[1], rest: plain.slice(m.index + m[0].length) }));
}

/**
 * Integrated loudness and true peak from `loudnorm=print_format=json`'s report (the last JSON object in the log), as
 * measureLoudness has always read it; null when there is none.
 */
export function parseLoudnorm(stderr: string): Loudness | null {
  const json = stderr.slice(stderr.lastIndexOf('{'));
  try {
    const data = JSON.parse(json.slice(0, json.indexOf('}') + 1)) as { input_i: string; input_tp: string };
    const lufs = Number(data.input_i);
    const peak = Number(data.input_tp);
    return { lufs: Number.isFinite(lufs) ? lufs : -Infinity, peak: Number.isFinite(peak) ? peak : -Infinity };
  } catch {
    return null;
  }
}

/** ebur128 reports -70 LUFS (its gate) for silence: that is no sound, as loudnorm's -inf. */
const EBUR128_FLOOR = -69.95;

/**
 * Integrated loudness (LUFS) from ebur128's own summary (the last one: filterLines); -Infinity for silence, null when
 * there is none. A sound whose format changes midway has a summary for each part, as ffmpeg then starts its filters
 * anew: a silent one is passed over for the last one with sound.
 */
export function parseEbur128(stderr: string): number | null {
  const told = filterLines(stderr, 'ebur128')
    .filter((l) => l.rest.startsWith('Summary:'))
    .map((l) => /\bI:\s*(-?(?:\d+(?:\.\d+)?|inf))\s*LUFS/.exec(l.rest)?.[1])
    .filter((v) => v !== undefined)
    .map((v) => (Number(v) > EBUR128_FLOOR ? Number(v) : -Infinity));
  return told.filter((v) => v > -Infinity).pop() ?? told.pop() ?? null;
}

/** Exports up to this long are measured with loudnorm (as «Normalize loudness» does); longer ones with ebur128. */
export const LOUDNORM_MAX_SECONDS = 120;

/** The meter of the check's sound pass for an export of `duration` seconds (see LOUDNORM_MAX_SECONDS). */
export function meterFilter(duration: number): string {
  return duration <= LOUDNORM_MAX_SECONDS ? 'loudnorm=print_format=json' : 'ebur128=framelog=quiet';
}

/**
 * Integrated loudness from the report of the meter that ran; null when it did not report. That meter wrote the last
 * line of either: what looks like the other one's report comes from a file's tags and is not read.
 */
export function parseMeter(stderr: string): number | null {
  const report = filterLines(stderr, 'ebur128|loudnorm').pop();
  if (!report) return null;
  return report.filter === 'ebur128' ? parseEbur128(stderr) : (parseLoudnorm(report.rest)?.lufs ?? null);
}

/** silencedetect's settings for the check: quieter than -50 dBFS for at least 50 ms is silence. */
export const SILENCE_FILTER = 'silencedetect=noise=-50dB:d=0.05';

/** Where silencedetect tells the start and the end of a silence, as leadingSilence reads them. */
const SILENCE_START = /silence_start:\s*(-?[\d.]+(?:e-?\d+)?)/;
const SILENCE_END = /silence_end:\s*([\d.]+(?:e-?\d+)?)/;

/**
 * Seconds of silence from the start, from silencedetect's log: the end of a silence that starts at the very start (0
 * when the sound starts at once). A silence that starts there and never ends lasts the whole `duration`.
 */
export function leadingSilence(stderr: string, duration: number): number {
  const start = SILENCE_START.exec(stderr);
  if (!start || Number(start[1]) > 0.01) return 0;
  const end = SILENCE_END.exec(stderr.slice(start.index));
  return end ? Math.min(duration, Number(end[1])) : duration;
}

/** A line of the log that silencedetect wrote ("[silencedetect @ 0x…] silence_start: 0"), not a line of a file's metadata. */
const SILENCE_LINE = /^\[[^\]]*silencedetect[^\]]*\]/;
/** Longer than any line of silencedetect: a line that passes it is another's, and only its end is waited for. */
const SILENCE_LINE_MAX = 1024;

/**
 * What leadingSilence needs from ffmpeg's log, picked out as the log arrives in chunks (`add`): silencedetect's first
 * line with a silence_start and its first silence_end from there on, whatever else the log holds before them (the
 * list of the inputs alone can be longer than any head that is kept). A line cut by the end of a chunk is put together
 * with the next one. `text` gives the lines kept, for leadingSilence.
 */
export function silenceLines(): { add: (chunk: string) => void; text: () => string } {
  let rest = '';
  let start = '';
  let end = '';
  const take = (raw: string) => {
    if (end) return;
    // Taken out line by line: a chunk of the log can end inside a colour code.
    const line = raw.replace(LOG_COLOURS, '');
    if (!SILENCE_LINE.test(line)) return;
    let from = 0;
    if (!start) {
      const m = SILENCE_START.exec(line);
      if (!m) return;
      start = line;
      from = m.index;
    }
    if (SILENCE_END.test(line.slice(from))) end = line;
  };
  return {
    add: (chunk) => {
      if (end) return;
      const lines = (rest + chunk).split(/\r\n|\n|\r/);
      rest = lines.pop() ?? '';
      // The start of a line this long is not needed: it is not silencedetect's (a space, so that it never reads as one).
      if (rest.length > SILENCE_LINE_MAX) rest = ' ';
      for (const line of lines) take(line);
    },
    text: () => {
      // The log's last line, when it ended without a line break.
      take(rest);
      return end && end !== start ? `${start}\n${end}` : start;
    },
  };
}
