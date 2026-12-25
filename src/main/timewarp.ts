// The sound of a clip with a speed curve, made for export.
//
// The clip's source is decoded once and laid along the curve by overlap-adding
// short grains (WSOLA): each grain is taken from where the curve says the
// source is at that moment, nudged by a few milliseconds so that its wave
// carries on the grain before it. The pitch stays as it was, every sound lands
// where the curve puts it (to within the nudge), and one file per clip comes
// out however many bends the curve has. Where the clip runs fast the grains
// come closer together, so no part of the source is skipped. Only the last
// second or so of source is held in memory, so the length of the clip does
// not matter.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { ffmpegPath, ffprobePath, run, tailLog } from './ffmpeg';
import { localInput } from './paths';
import { applyPriority } from './load';
import { SEEK_BY_CLOCK, type DecoderSpec, type LoadPriority, type WarpSegment } from '../shared/api';

/**
 * The message of a decode of a clip's sound that failed without a word from ffmpeg; the page
 * shows it in words (export.soundUnreadable).
 */
export const SOUND_UNREADABLE = 'KADRO_SOUND_UNREADABLE';

/**
 * What ffmpeg 6.1.1 writes when the file it reads breaks off, although it then ends with exit code 0, as at the normal
 * end of a file. Only exact words seen in such runs (2026-12-24, S14): a decoder's own complaints ("co located POCs
 * unavailable", "mmco: unref short failure", "Invalid NAL unit size", "Error splitting the input into NAL units") come
 * with files that play well too and must never be added here.
 */
const READ_ERRORS = [
  // An MP4 or MOV cut off, or whose reads are refused from some place on ("stream 0, offset 0xa7140: partial file").
  'partial file',
  // An MKV or WebM cut off.
  'File ended prematurely',
  // Any file whose reads are refused from some place on (a drive or a network folder that drops out); the first of the
  // two from the demuxer, the second from its reader ("…: Permission denied").
  'Error during demuxing',
  'Error retrieving a packet from demuxer',
  // The same in an MKV ("Read error at pos. 1134091 (0x114e0b)").
  'Read error at pos',
];

/**
 * Looks for READ_ERRORS in the log of an ffmpeg that reads `file`, as it arrives: a log cut to its last part may have
 * lost the line, as a damaged file can add hundreds after it. `said()` is the first such line, '' while there is none.
 * The file's own name does not count (a clip may be called "partial file.mp4").
 */
export function readErrorLines(file: string): { add(chunk: string): void; said(): string } {
  let found = '';
  let rest = '';
  const look = (line: string) => {
    const words = line.split(file).join('');
    if (!found && READ_ERRORS.some((p) => words.includes(p))) found = line.trim();
  };
  return {
    add(chunk) {
      if (found) return;
      const lines = (rest + chunk).split(/\r?\n/);
      // A line is looked at once it is whole; one without an end is no message and only its last part is kept.
      rest = lines.pop()!.slice(-4000);
      for (const line of lines) look(line);
    },
    said() {
      look(rest);
      return found;
    },
  };
}

/**
 * How long the end of an ffmpeg is waited for once its output has ended (ms). It ends within a few ms of that; on a PC
 * under full load, or with a file on a network folder that is slow to close, it may take far longer, and giving up then
 * would hide that it failed. Five seconds is what the export gives each step of its clean-up. Only a process that
 * closed its output and stays alive costs that long, once.
 */
export const EXIT_WAIT_MS = 5000;

/** `exited`'s value, or undefined when it does not come within EXIT_WAIT_MS. */
export function exitWithin<T>(exited: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), EXIT_WAIT_MS)));
  return Promise.race([exited, late]).finally(() => clearTimeout(timer));
}

/**
 * The sound of a clip on a speed curve whose decode stopped with an error before the clip's end:
 * KADRO_SOUND_BROKE|<path>|<second>|<ffmpeg's words, for the console>. The second is the clip's own in renderWarped's
 * error, the export's in the one main/render.ts passes on (renderer/core/readProblem.ts soundBroke reads it).
 */
export const SOUND_BROKE = 'KADRO_SOUND_BROKE';
export class SoundBroke extends Error {
  constructor(
    path: string,
    /** Seconds into the clip at which its sound ends. */
    readonly at: number,
    readonly said: string,
  ) {
    super([SOUND_BROKE, path, at.toFixed(3), said].join('|'));
  }
}

/**
 * Sound missing at the very end of a clip that is not worth a word (s): five frames at 25 a second, as the picture has
 * it (renderer/engine/exporter.ts HOLD_FRAMES).
 */
const SOUND_END_SLACK = 0.2;

/**
 * How much later than a read's start its file's sound may begin before the gap counts: a gap
 * that small (or none, as in every file whose sound starts with it) reads exactly as before.
 */
export const LATE_SOUND = 0.001;

const leads = new Map<string, Promise<number>>();

/**
 * Seconds from the start of `file`, where ffmpeg's -ss counts from, to the start of its first
 * sound track: more than 0 when the sound begins later than the picture (a screen recording
 * whose sound came in late, a file cut that way). 0 when the sound starts with the file, has no
 * time of its own (WAV) or the file cannot be probed. Probed once per version of a file.
 */
export function soundLead(file: string): Promise<number> {
  // A WAV has no times of its own: nothing to probe (and nothing waits for a probe).
  if (/\.wav$/i.test(file)) return Promise.resolve(0);
  let key: string;
  try {
    const st = fs.statSync(file);
    key = `${file}\n${st.size}\n${st.mtimeMs}`;
  } catch {
    return Promise.resolve(0);
  }
  let lead = leads.get(key);
  if (!lead) {
    lead = run(ffprobePath(), ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=start_time:format=start_time', '-of', 'json', file])
      .then((r) => {
        const j = JSON.parse(r.stdout.toString()) as { streams?: { start_time?: string }[]; format?: { start_time?: string } };
        const sound = Number(j.streams?.[0]?.start_time);
        const start = Number(j.format?.start_time);
        return Number.isFinite(sound) && Number.isFinite(start) ? Math.max(0, sound - start) : 0;
      })
      .catch(() => 0);
    leads.set(key, lead);
  }
  return lead;
}

/**
 * The seek for reading sound from `at` seconds into `file`. From the very start of a WebM there is
 * none: '-ss 0' on the WebM that background removal makes (VP9 picture, Opus sound) gives the sound
 * 40 ms early, read from the start it is in place. Every other file keeps '-ss' (ffmpeg's AAC in
 * MP4 and Matroska files read differently without it).
 */
export function soundSeek(file: string, at: number): string[] {
  return Math.abs(at) < 5e-7 && /\.webm$/i.test(file) ? [] : ['-ss', at.toFixed(6)];
}

/**
 * How far before the moment asked for a file of SEEK_BY_CLOCK is opened, seconds. ffmpeg jumps into such a file by time
 * stamps, to a place that is seldom a key frame, and gives no picture (H.265: grey ones) up to the next key frame. 12 s
 * holds the 250 frames that x264 leaves between two of them at 24 frames a second and up. Where they lie further apart
 * the first picture that comes is held up to its own time, and every later one is in step.
 */
const CLOCK_LEAD = 12;
/** What a time stamp may lie before the moment and still count as on it: the stamps and the start are rounded. */
const CLOCK_SLACK = 0.002;
/**
 * An .flv has its key frames listed or is read up to one, so ffmpeg's plain seek finds the picture; only near its start
 * (up to about 0.1 s with B-frames) it goes to the second key frame. Its first second is read from the start instead.
 */
const FLV_HEAD = 1;
/**
 * Time stamps that jump by more than this (or back at all: by more than 0.1 s), seconds, are a hole in the file's clock: a
 * joined recording, a TV recording with a part cut out. Read without -copyts, ffmpeg closes such holes itself, with these
 * limits (dts_delta_threshold); the preview's copy and the sound are read that way. With -copyts pictureSeek does it.
 */
const CLOCK_HOLE = 10;
/** What ffprobe calls the containers of SEEK_BY_CLOCK: a file may be named .ts and be something else. */
export const CLOCK_CONTAINER = /^(?:mpegts|mpeg|flv)$/;
const isFlv = (file: string): boolean => /\.flv$/i.test(file);

/** How the picture of a file of SEEK_BY_CLOCK is read from a moment on (pictureSeek). */
export interface PictureSeek {
  /** Before '-i'. It holds -copyts, which counts for the whole command: only for an ffmpeg that reads this file alone. */
  seek: string[];
  /** The filters that close holes in the clock and drop the frames before the moment. */
  trim: string;
  /**
   * The filter after it: the moment becomes second 0. A picture that begins later (the file's picture starts after its
   * sound, a key frame lies too far back) keeps its own time; one less than a frame late is the clip's first
   * picture, at 0, as with every other file. So is one that comes more than CLOCK_HOLE late after a jump: the moment
   * lies in a hole of the clock, where it would stand still for minutes.
   */
  place: string;
}

/**
 * How to read the picture of `file` from `at` seconds on by its own time stamps, or null where ffmpeg's plain seek is
 * right (every container but those of SEEK_BY_CLOCK) and where `clock` is not known (its probe failed): the caller then
 * uses the arguments it always had. -start_at_zero is not used: it is wrong when the picture begins after the sound.
 */
export function pictureSeek(file: string, at: number, clock: DecoderSpec['clock']): PictureSeek | null {
  if (!clock || !SEEK_BY_CLOCK.test(file)) return null;
  const { start, frame } = clock;
  // They go into filter text: numbers only.
  if (typeof start !== 'number' || !Number.isFinite(start) || typeof frame !== 'number' || !Number.isFinite(frame) || frame <= 0) return null;
  if (isFlv(file) && at >= FLV_HEAD) return null;
  const from = at - CLOCK_LEAD;
  const jump = from > 0.001;
  const moment = start + at;
  return {
    // ffmpeg's own cut at the jump (accurate_seek) would come before the holes are closed: it drops a joined recording's
    // second part where its clock begins anew.
    seek: ['-copyts', ...(jump ? ['-noaccurate_seek', '-ss', from.toFixed(6)] : [])],
    trim: `setpts='PTS-st(0,ld(0)+if(lt(PTS-PREV_INPTS,-0.1/TB)+gt(PTS-PREV_INPTS,${CLOCK_HOLE}/TB),PTS-PREV_INPTS-${frame.toFixed(6)}/TB,0))',trim=start=${(moment - CLOCK_SLACK).toFixed(6)}`,
    // Half of the slack less than a frame: in a run of frames the first one kept is never later than that, so where a
    // clip is split no picture is shown twice.
    place: `setpts='PTS-if(lt(STARTT,${(moment + frame - CLOCK_SLACK / 2).toFixed(6)})${jump ? `+gt(STARTT,${(moment + CLOCK_HOLE).toFixed(6)})` : ''},STARTPTS,${moment.toFixed(6)}/TB)'`,
  };
}

/** How far before the moment a jump to an absolute time stamp goes for sound, seconds: the first packet after it may lie a little late. */
const SOUND_LEAD = 0.5;

/** How the sound of a file of SEEK_BY_CLOCK is read where ffmpeg's plain seek misses it (soundRead). */
export interface SoundRead {
  /** Before '-t' and '-i'. */
  seek: string[];
  /**
   * Seconds that the read begins before the moment asked for: they are read too (added to '-t') and dropped (soundSkip).
   * Below 0: the sound begins that much after the moment, and the read counts from the sound.
   */
  skip: number;
}

/** Where a file's clock, its first picture track and its first sound track start (seconds, as ffprobe tells them). */
interface Starts {
  flv: boolean;
  file: number;
  /** Where a clip's place in the file is counted from (main/media.ts clockStart): the first of the two tracks; an .flv's: the file. */
  origin: number;
  video: number | null;
  audio: number;
}

const starts = new Map<string, Promise<Starts | null>>();

/** The Starts of `file`, probed once per version of it; null when they cannot be told, and for a file that is another container inside. */
function startsOf(file: string): Promise<Starts | null> {
  let key: string;
  try {
    const st = fs.statSync(file);
    key = `${file}\n${st.size}\n${st.mtimeMs}`;
  } catch {
    return Promise.resolve(null);
  }
  let found = starts.get(key);
  if (!found) {
    found = run(ffprobePath(), ['-v', 'error', '-show_entries', 'stream=codec_type,start_time:format=start_time,format_name', '-of', 'json', file])
      .then((r) => {
        // A file that it cannot open (held by another program) ends it with 1, and it still prints an empty, valid answer.
        if (r.code !== 0) throw new Error('ffprobe failed');
        const j = JSON.parse(r.stdout.toString()) as { streams?: { codec_type?: string; start_time?: string }[]; format?: { start_time?: string; format_name?: string } };
        const container = j.format?.format_name ?? '';
        if (!CLOCK_CONTAINER.test(container)) return null;
        const first = (type: string) => Number(j.streams?.find((s) => s.codec_type === type)?.start_time);
        const [whole, video, audio] = [Number(j.format?.start_time), first('video'), first('audio')];
        if (!Number.isFinite(whole) || !Number.isFinite(audio)) return null;
        const flv = container === 'flv';
        const picture = Number.isFinite(video) ? video : null;
        return { flv, file: whole, origin: flv ? whole : Math.min(audio, picture ?? audio), video: picture, audio };
      })
      .catch(() => {
        // Only this read goes on without them: a probe that failed once (a busy PC, a network folder) is asked again.
        starts.delete(key);
        return null;
      });
    starts.set(key, found);
  }
  return found;
}

/**
 * How to read the sound of `file` from `at` seconds on where the plain seek (soundSeek) gives it from another place, or
 * null where that is right: every container but those of SEEK_BY_CLOCK, and most reads of those too. Two cases:
 *  - a transport or program stream whose sound does not begin the file (the picture comes first, another program or language does).
 *    With the sound alone read, ffmpeg 6.1 corrects the file's start to the sound's and from then on counts the times
 *    of a jump wrong by the whole start time stamp (1.4 s in most files; ts_offset in ffmpeg's log). A jump to
 *    an absolute time stamp (-seek_timestamp) is not touched by it, and a read from the start counts from the sound;
 *  - a file whose picture begins clearly after its sound (and the head of an .flv): a jump before the first picture goes
 *    to that picture, and the sound before it is lost; a later one may land behind the first packets of the sound.
 */
export async function soundRead(file: string, at: number): Promise<SoundRead | null> {
  if (!SEEK_BY_CLOCK.test(file)) return null;
  const s = await startsOf(file);
  if (!s) return null;
  const { flv } = s;
  // An .flv is not a stream whose start ffmpeg corrects.
  const lead = flv ? 0 : s.audio - s.origin;
  const picture = s.video === null ? 0 : s.video - s.origin;
  const head = picture + (flv ? FLV_HEAD / 2 : 0);
  // Up to 0.1 s nothing is lost: ffmpeg jumps 0.13 s ahead of the moment by itself.
  const latePicture = flv ? at < head : picture > 0.1;
  if (Math.abs(lead) < 2e-6 && (flv || Math.abs(s.audio - s.file) < 2e-6) && !latePicture) return null;
  // Near the start: no jump at all. The times then count from the first sound (an .flv's from the file's start).
  if (at < Math.max(head, lead) + 2 * SOUND_LEAD) return { seek: [], skip: at - lead };
  return { seek: ['-seek_timestamp', '1', '-ss', (s.origin + at - SOUND_LEAD).toFixed(6)], skip: SOUND_LEAD };
}

/** The filters that begin a chain of sound read by `read`: what lies before the moment goes, and the moment is second 0. */
export function soundSkip(read: SoundRead | null | undefined): string[] {
  if (!read || Math.abs(read.skip) < 5e-7) return [];
  const by = Math.abs(read.skip).toFixed(6);
  return read.skip > 0 ? [`atrim=start=${by}`, `asetpts=PTS-${by}/TB`] : [`asetpts=PTS+${by}/TB`];
}

/** The '-t' that goes with `read` for `length` seconds of sound from the moment on. */
export const soundLength = (read: SoundRead | null | undefined, length: number): number => (read ? Math.max(0.01, length + read.skip) : length);

export const WARP_RATE = 48000;
/** Frames in a grain (43 ms). */
const GRAIN = 2048;
const HALF = GRAIN / 2;
/** Output frames between two grains: half a grain at normal speed and slower, less when faster. */
const MAX_HOP = HALF;
const MIN_HOP = 32;
/**
 * In how many grains each source frame is, where the clip runs fast. More keeps
 * every bit of the source but mixes more grains into each moment, which softens
 * short hits; 1.6 keeps them loudest (measured on clicks from 1.25× to 8×).
 */
const COVER = 1.6;
/**
 * How far a grain may be nudged either way to meet the one before it, frames
 * (11 ms). Wider makes joins smoother on sustained sound but lets clicks and
 * hits drift further from their place, and loses more of them.
 */
const SEEK = 512;
/** Frames compared when looking for the best nudge (at most: the frames two grains share). */
const CMP = 1536;

/** Source seconds that pass in the first `tau` seconds of a segment. */
function advance(g: WarpSegment, tau: number): number {
  const k = Math.log(g.v1 / g.v0);
  return Math.abs(k) < 1e-6 ? g.v0 * tau : ((g.v0 * g.d) / k) * Math.expm1((k * tau) / g.d);
}

/** Where each segment ends in the source (seconds after the first frame of the map). */
export function segmentEnds(segs: WarpSegment[]): number[] {
  return segs.map((g) => g.s + advance(g, g.d));
}

/**
 * Source position (seconds after the first frame of the map) reached `t`
 * seconds along it. Before the map and past its end the edge speed continues.
 */
export function warpSource(segs: WarpSegment[], t: number): number {
  const first = segs[0];
  if (t <= first.t) return first.s + (t - first.t) * first.v0;
  let lo = 0;
  let hi = segs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (segs[mid].t <= t) lo = mid;
    else hi = mid - 1;
  }
  const g = segs[lo];
  if (t >= g.t + g.d) return g.s + advance(g, g.d) + (t - g.t - g.d) * g.v1;
  return g.s + advance(g, t - g.t);
}

/** Segments a map can be made of: in order, each with a length and speeds above zero. */
export function usableWarp(segs: WarpSegment[] | undefined): WarpSegment[] {
  return (segs ?? [])
    .filter((g) => g && g.d > 1e-6 && g.v0 > 0 && g.v1 > 0 && Number.isFinite(g.t) && Number.isFinite(g.s) && Number.isFinite(g.v0) && Number.isFinite(g.v1))
    .sort((a, b) => a.t - b.t);
}

/** Decoded source, stereo, of which only the stretch still needed is held. Frames outside it read as silence. */
export class WarpSource {
  private buf = new Float32Array(1 << 17);
  /** Frame number of the first frame held, and how many are held. */
  private base = 0;
  private count = 0;

  /** One frame past the last one received. */
  get end(): number {
    return this.base + this.count;
  }

  /** Adds frames (left and right in turn) after those already received. */
  append(samples: Float32Array): void {
    const need = (this.count << 1) + samples.length;
    if (need > this.buf.length) {
      const grown = new Float32Array(Math.max(need, this.buf.length * 2));
      grown.set(this.buf.subarray(0, this.count << 1));
      this.buf = grown;
    }
    this.buf.set(samples, this.count << 1);
    this.count += samples.length >> 1;
  }

  /** Forgets the frames before `frame`. */
  drop(frame: number): void {
    const n = Math.min(this.count, Math.floor(frame) - this.base);
    // Moving the rest costs a copy: worth it only for a good part of the buffer.
    if (n < 1 << 15) return;
    this.buf.copyWithin(0, n << 1, this.count << 1);
    this.base += n;
    this.count -= n;
  }

  /** Left + right of `n` frames from `from` on, every `step`-th one. */
  mono(from: number, n: number, step: number, out: Float32Array): void {
    const buf = this.buf;
    const last = this.count;
    let j = from - this.base;
    for (let i = 0; i < n; i++, j += step) out[i] = j >= 0 && j < last ? buf[j << 1] + buf[(j << 1) + 1] : 0;
  }

  /** Adds GRAIN frames from `from` on, times the window, to `x` (left and right in turn) and the window to `w`, both from `at` on. */
  addGrain(from: number, at: number, x: Float32Array, w: Float32Array): void {
    const buf = this.buf;
    const last = this.count;
    let j = from - this.base;
    for (let i = 0; i < GRAIN; i++, j++) {
      const k = at + i;
      const h = HANN[i];
      w[k] += h;
      if (j < 0 || j >= last) continue;
      x[k << 1] += h * buf[j << 1];
      x[(k << 1) + 1] += h * buf[(j << 1) + 1];
    }
  }
}

const HANN = (() => {
  const w = new Float32Array(GRAIN);
  for (let i = 0; i < GRAIN; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * (i + 0.5)) / GRAIN);
  return w;
})();

/**
 * Lays a source along a map, grain by grain. `position(f)` is the source frame
 * heard at output frame `f`. Call `need()` to learn how much source the next
 * block wants, then `next()` for the block (left and right in turn); `null`
 * when `total` frames are out.
 */
export class WarpStretch {
  /** Output frame at the centre of the next grain. */
  private centre = 0;
  /** Source frame at the centre of the grain before, and the output frames to the next one. */
  private prev = 0;
  private hop = MAX_HOP;
  private first = true;
  /** Output frames given out so far; the gathering buffers start at output frame `base`. */
  private written = 0;
  private base = -HALF;
  private readonly x = new Float32Array(GRAIN * 4);
  private readonly w = new Float32Array(GRAIN * 2);
  private readonly ref = new Float32Array(CMP / 4);
  private readonly area = new Float32Array(Math.ceil((2 * SEEK + CMP) / 4) + 2);
  private readonly fine = new Float32Array(CMP / 2);
  private readonly fineRef = new Float32Array(CMP / 2);

  constructor(
    private readonly src: WarpSource,
    private readonly position: (frame: number) => number,
    private readonly total: number,
  ) {}

  /** Where the curve puts the source at an output frame. */
  private ideal(at: number): number {
    return Math.round(this.position(at));
  }

  /** Source frames per output frame around an output frame. */
  private speedAt(at: number): number {
    return Math.max(1e-3, (this.position(at + 128) - this.position(at - 128)) / 256);
  }

  /** Where the grain before would carry on to at the next centre. */
  private natural(): number {
    return this.prev + this.hop;
  }

  /** One frame past the last source frame the next grain may read. */
  need(): number {
    const ideal = this.ideal(this.centre);
    return Math.max(ideal + SEEK, this.first ? ideal : this.natural()) + HALF + 8;
  }

  /** The first source frame still wanted: everything before it can be forgotten. */
  keep(): number {
    const ideal = this.ideal(this.centre);
    return Math.min(ideal - SEEK, this.first ? ideal : this.natural()) - HALF - 8;
  }

  /** How well a grain centred at `at` carries on the one before, over `n` of the frames they share (0: not at all). */
  private match(at: number, from: number, n: number): number {
    this.src.mono(at + from, n / 2, 2, this.fine);
    let dot = 0;
    let energy = 0;
    for (let i = 0; i < n / 2; i++) {
      dot += this.fineRef[i] * this.fine[i];
      energy += this.fine[i] * this.fine[i];
    }
    return dot / Math.sqrt(energy + 1e-9);
  }

  /** Centre of this grain in the source: near `ideal`, where its wave best carries on the grain before. */
  private choose(ideal: number): number {
    if (this.first) return ideal;
    const natural = this.natural();
    // Running on is the perfect match whenever the curve allows it.
    if (Math.abs(natural - ideal) <= SEEK) return natural;
    // The frames both grains cover in the output (as an offset from the new grain's centre), or the middle of them.
    const n = Math.max(256, Math.min(CMP, (GRAIN - this.hop) & ~3));
    const from = -Math.round(this.hop / 2) - n / 2;
    this.src.mono(natural + from, n / 2, 2, this.fineRef);
    let loud = 0;
    for (let i = 0; i < n / 2; i++) loud += this.fineRef[i] * this.fineRef[i];
    // Silence before it: nothing to meet.
    if (loud < 1e-7) return ideal;
    // A coarse look over the whole range, every fourth frame…
    this.src.mono(natural + from, n / 4, 4, this.ref);
    const span = Math.round((2 * SEEK) / 4);
    this.src.mono(ideal - SEEK + from, span + n / 4, 4, this.area);
    let best = span / 2;
    let bestScore = -Infinity;
    // …from the middle outwards, so equal matches keep the grain where the curve wants it.
    for (let step = 0; step <= span; step++) {
      const lag = span / 2 + ((step & 1 ? 1 : -1) * ((step + 1) >> 1));
      if (lag < 0 || lag > span) continue;
      let dot = 0;
      let energy = 0;
      for (let i = 0; i < n / 4; i++) {
        const v = this.area[lag + i];
        dot += this.ref[i] * v;
        energy += v * v;
      }
      const score = dot / Math.sqrt(energy + 1e-9);
      if (score > bestScore + 1e-9) {
        bestScore = score;
        best = lag;
      }
    }
    if (!(bestScore > 0)) return ideal;
    // …then frame by frame around the best of them.
    const coarse = ideal - SEEK + best * 4;
    let at = coarse;
    let top = -Infinity;
    for (let d = -3; d <= 3; d++) {
      const cand = Math.min(ideal + SEEK, Math.max(ideal - SEEK, coarse + d));
      const score = this.match(cand, from, n);
      if (score > top) {
        top = score;
        at = cand;
      }
    }
    return at;
  }

  /**
   * Adds one grain and returns the frames that are complete since the last
   * call (often none at the start, when grains come close together): exactly
   * one grain per call, so `need()` always covers what it reads.
   */
  next(): Float32Array | null {
    if (this.written >= this.total) return null;
    {
      const ideal = this.ideal(this.centre);
      const at = this.choose(ideal);
      this.src.addGrain(at - HALF, this.centre - HALF - this.base, this.x, this.w);
      this.first = false;
      this.prev = at;
      // Faster than normal, the grains come closer, so that each source frame is in more than one of them.
      this.hop = Math.max(MIN_HOP, Math.min(MAX_HOP, Math.round(GRAIN / (COVER * this.speedAt(this.centre)))));
      this.centre += this.hop;
      // Everything before the next grain's first frame is complete.
      const ready = Math.min(this.total, this.centre - HALF);
      if (ready <= this.written) return NOTHING;
      const n = ready - this.written;
      const block = new Float32Array(n * 2);
      const off = this.written - this.base;
      for (let i = 0; i < n; i++) {
        const w = this.w[off + i];
        const g = w > 1e-6 ? 1 / w : 0;
        block[i << 1] = this.x[(off + i) << 1] * g;
        block[(i << 1) + 1] = this.x[((off + i) << 1) + 1] * g;
      }
      this.written = ready;
      // Move what is still being gathered to the front.
      const keepFrom = this.written - this.base;
      const keepLen = this.w.length - keepFrom;
      this.w.copyWithin(0, keepFrom);
      this.w.fill(0, keepLen);
      this.x.copyWithin(0, keepFrom << 1);
      this.x.fill(0, keepLen << 1);
      this.base = this.written;
      return block;
    }
  }
}

const NOTHING = new Float32Array(0);

/** Lays a whole source (left and right in turn) along a map in one go: for tests and short sounds. */
export function warpSamples(samples: Float32Array, position: (frame: number) => number, total: number): Float32Array {
  const src = new WarpSource();
  src.append(samples);
  const st = new WarpStretch(src, position, total);
  const out = new Float32Array(total * 2);
  let at = 0;
  for (let b = st.next(); b; b = st.next()) {
    out.set(b, at);
    at += b.length;
  }
  return out;
}

function wavHeader(frames: number, rate: number): Buffer {
  const data = frames * 8;
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'ascii');
  h.writeUInt32LE(Math.min(0xffffffff, 36 + data), 4);
  h.write('WAVEfmt ', 8, 'ascii');
  h.writeUInt32LE(16, 16);
  // 32-bit float, stereo.
  h.writeUInt16LE(3, 20);
  h.writeUInt16LE(2, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 8, 28);
  h.writeUInt16LE(8, 32);
  h.writeUInt16LE(32, 34);
  h.write('data', 36, 'ascii');
  h.writeUInt32LE(Math.min(0xffffffff, data), 40);
  return h;
}

/**
 * Resolves when `out` takes data again. A stream that failed (full disk, folder
 * not writable) never sends 'drain', so its 'error' or 'close' ends the wait too,
 * and one that has already failed does not wait at all.
 */
function room(out: fs.WriteStream): Promise<void> {
  if (out.errored || out.destroyed) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const go = () => {
      out.off('drain', go);
      out.off('error', go);
      out.off('close', go);
      resolve();
    };
    out.on('drain', go);
    out.on('error', go);
    out.on('close', go);
  });
}

/** The second of a clip of `duration` at which its map (`sourceAt`, never falling) reaches source second `end`, where the sound read ends. */
function heardUntil(sourceAt: (t: number) => number, duration: number, end: number): number {
  if (sourceAt(duration) <= end) return duration;
  let lo = 0;
  let hi = duration;
  for (let i = 0; i < 50; i++) {
    const mid = (lo + hi) / 2;
    if (sourceAt(mid) <= end) lo = mid;
    else hi = mid;
  }
  return lo;
}

export interface WarpJob {
  path: string;
  /** Source second at which the map begins. */
  sourceIn: number;
  warp: WarpSegment[];
  /** Seconds into the map at which the wanted sound begins, and how long it is. */
  from: number;
  duration: number;
}

/**
 * Writes the sound of `job` as a WAV file (48 kHz, stereo, float): exactly
 * `duration` seconds, the source following the map, and resolves true. It
 * resolves false, writing nothing, when ffmpeg read the file without an error
 * but found no sound in that stretch of it (a sound track that ends before the
 * clip or starts after it, a range past the end of the file): the clip is
 * silent there, as it is without a curve. A file that cannot be read or has no
 * sound track still rejects, with ffmpeg's message. Once `signal` is aborted
 * the decode stops and the call rejects with 'cancelled'. `priority` lowers its
 * ffmpeg (the export's load, Settings → Performance).
 * A decode that stops in the middle of the clip's sound rejects with SoundBroke when ffmpeg failed. When it ended
 * as usual but the file broke off (READ_ERRORS), the rest of the clip is silent and `onCut` is told
 * the second of the clip from which on. Sound that ends early for any other reason (a track shorter than the picture)
 * is silent from there without a word, as without a curve.
 */
export async function renderWarped(job: WarpJob, outFile: string, signal?: AbortSignal, priority?: LoadPriority, onCut?: (at: number) => void): Promise<boolean> {
  localInput(job.path);
  const segs = usableWarp(job.warp);
  // Not reached from an export, which lays out only clips with a usable curve.
  if (segs.length === 0) throw new Error(SOUND_UNREADABLE);
  if (signal?.aborted) throw new Error('cancelled');
  const rate = WARP_RATE;
  const total = Math.max(1, Math.round(job.duration * rate));
  const sourceAt = (t: number) => job.sourceIn + warpSource(segs, job.from + t);
  // Numbers so large that the curve's own sums overflow (a hand-made project file: a clip of 1e308 seconds) give no
  // place in the file: the loop below would read nothing and never end, on awaits that are settled already, so that
  // the process stops answering. Refused before anything is started.
  if (!Number.isFinite(sourceAt(0)) || !Number.isFinite(sourceAt(job.duration))) throw new Error(SOUND_UNREADABLE);
  // A little before and after, so the first and last grains have something to lean on.
  const margin = (GRAIN + SEEK + 64) / rate;
  const first = Math.max(0, sourceAt(0) - margin);
  const length = Math.max(0.05, sourceAt(job.duration) - first + margin + 0.05);
  // The decode below is taken to start at source second `first`. Sound that begins later in the
  // file gets silence from the seek point up to it (aresample's first_pts), instead of moving up.
  const late = (await soundLead(job.path)) - first > LATE_SOUND;
  // Transport and program streams (and the head of an .flv) where the plain seek misses the moment.
  const read = await soundRead(job.path, first);
  if (signal?.aborted) throw new Error('cancelled');
  const af = [...soundSkip(read), ...(late ? [`aresample=${rate}:async=1:first_pts=0`] : [])];
  // The first sound track, as the mix ([N:a]) and the proxies take: left to itself
  // ffmpeg picks the default track or the one with the most channels.
  const proc = spawn(
    ffmpegPath(),
    [
      '-hide_banner', '-loglevel', 'error', ...(read?.seek ?? soundSeek(job.path, first)), '-t', soundLength(read, length).toFixed(6), '-i', job.path, '-map', '0:a:0', '-vn', '-sn', '-dn',
      ...(af.length ? ['-af', af.join(',')] : []),
      '-ac', '2', '-ar', String(rate), '-f', 'f32le', 'pipe:1',
    ],
    { windowsHide: true },
  );
  applyPriority(proc, priority);
  let stderr = '';
  const readErrors = readErrorLines(job.path);
  proc.stderr?.on('data', (c: Buffer) => {
    const text = c.toString();
    readErrors.add(text);
    stderr = (stderr + text).slice(-4000);
  });
  const exited = new Promise<{ error: Error | null; code: number | null }>((resolve) => {
    proc.on('error', (e) => resolve({ error: e, code: null }));
    proc.on('close', (code) => resolve({ error: null, code }));
  });
  // Stopping kills the decode: its output ends, and the steps below see the signal and give up.
  const stop = () => proc.kill();
  signal?.addEventListener('abort', stop);
  try {
    const src = new WarpSource();
    const stretch = new WarpStretch(src, (f) => (sourceAt(f / rate) - first) * rate, total);
    const chunks = proc.stdout![Symbol.asyncIterator]();
    let ended = false;
    let received = 0;
    // Bytes of a frame cut in two by the end of a chunk.
    let rest = Buffer.alloc(0);
    const fill = async (upTo: number): Promise<void> => {
      while (!ended && src.end < upTo) {
        const r = await chunks.next();
        if (r.done) {
          ended = true;
          break;
        }
        const data: Buffer = rest.length ? Buffer.concat([rest, r.value as Buffer]) : (r.value as Buffer);
        const whole = data.length - (data.length % 8);
        rest = whole < data.length ? Buffer.from(data.subarray(whole)) : Buffer.alloc(0);
        if (whole === 0) continue;
        // A copy that starts on a four-byte boundary, as float arrays need.
        const aligned = new Float32Array(whole / 4);
        Buffer.from(aligned.buffer).set(data.subarray(0, whole));
        src.append(aligned);
        received += whole / 8;
      }
    };

    // Source for the first grain, before anything is written. If the decode gives not one frame,
    // it either failed or found no sound in the range. Its output ended by itself, so ffmpeg ends
    // on its own and its exit code tells which (the code of a killed ffmpeg would mean nothing).
    try {
      await fill(stretch.need());
      if (signal?.aborted) throw new Error('cancelled');
    } catch (e) {
      proc.stdout?.destroy();
      proc.kill();
      throw e;
    }
    if (ended && received === 0) {
      const { error, code } = await exited;
      if (signal?.aborted) throw new Error('cancelled');
      if (error) throw error;
      if (code !== 0) throw new Error(stderr.trim() || SOUND_UNREADABLE);
      // Broken off before the clip's first sound: silent all through, and told as one that breaks off later.
      if (job.duration > SOUND_END_SLACK && readErrors.said()) onCut?.(0);
      return false;
    }

    const out = fs.createWriteStream(outFile);
    const finished = new Promise<void>((resolve, reject) => {
      out.on('finish', resolve);
      out.on('error', reject);
    });
    // Awaited only after the loop: until then a write error must not count as an unhandled rejection.
    finished.catch(() => undefined);
    let broke: SoundBroke | null = null;
    let cut: number | null = null;
    try {
      out.write(wavHeader(total, rate));
      for (;;) {
        // The file cannot be written (full disk, temp folder not writable): stop; `await finished`
        // throws why. Stopped from outside: stop as well.
        if (out.errored || signal?.aborted) break;
        await fill(stretch.need());
        const block = stretch.next();
        if (!block) break;
        if (block.length && !out.write(Buffer.from(block.buffer, block.byteOffset, block.byteLength))) await room(out);
        src.drop(stretch.keep());
      }
      // The decode ended by itself with the clip's end still to come: asked why before the kill below, whose code
      // would mean nothing. One that gave all the clip needs is not asked.
      const heard = ended ? heardUntil(sourceAt, job.duration, first + received / rate) : job.duration;
      if (job.duration - heard > SOUND_END_SLACK && !out.errored && !signal?.aborted) {
        const end = await exitWithin(exited);
        if (end && !end.error && end.code !== 0) broke = new SoundBroke(job.path, heard, tailLog(stderr) || `ffmpeg exited with code ${end.code}`);
        else if (end?.code === 0 && readErrors.said()) cut = heard;
      }
    } finally {
      out.end();
      proc.stdout?.destroy();
      proc.kill();
    }
    if (signal?.aborted) {
      // What was written does not matter; the file only has to be closed.
      await finished.catch(() => undefined);
      throw new Error('cancelled');
    }
    try {
      await finished;
    } catch (e) {
      // Name the file: it is in the system's temp folder, which may be on another drive than the export.
      if (e instanceof Error && !e.message.includes(outFile)) e.message += ` '${outFile}'`;
      throw e;
    }
    const { error } = await exited;
    if (error) throw error;
    // Not reached for a sane decode (no frames ends above); kept as a guard.
    if (received === 0) throw new Error(stderr.trim() || SOUND_UNREADABLE);
    if (broke) throw broke;
    if (cut !== null) onCut?.(cut);
    return true;
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}
