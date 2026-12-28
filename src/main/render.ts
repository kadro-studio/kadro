// Export pipeline on the main-process side.
//  * Decoders: ffmpeg processes that stream raw RGBA frames of a source clip
//    to the renderer, which composites them exactly like the live preview.
//  * Encoder jobs: an ffmpeg process that receives composited RGBA frames on
//    stdin, mixes the audio plan with filters and writes the output file.
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ffmpegPath, hwEncoders, run, tailLog } from './ffmpeg';
import { FFMPEG_COPY_FOLDER } from './ffmpegCopy';
import { leadingSilence, meterFilter, parseMeter, SILENCE_FILTER, silenceLines } from './loudness';
import { localInput } from './paths';
import { applyPriority, cleanLoad, decoderThreadArgs, encoderThreadArgs, graphThreadArgs, shiftCpuUsed, shiftPreset } from './load';
import { exitWithin, LATE_SOUND, pictureSeek, readErrorLines, renderWarped, segmentEnds, SOUND_BROKE, SoundBroke, soundLead, soundLength, soundRead, soundSeek, soundSkip, usableWarp, type SoundRead } from './timewarp';
import {
  AUDIO_FX,
  eqGain,
  fadeCurveOf,
  FFMPEG_FADE,
  frameBytes,
  type AudioSegment,
  type DecoderSpec,
  type ExportResult,
  type ExportSpec,
  type HwEncoder,
  type LoadPriority,
  type MatteSpec,
  type SoundCheck,
  type SoundCheckSpec,
  type SoundCut,
  type WarpSegment,
} from '../shared/api';

let nextId = 1;
const newId = (prefix: string) => `${prefix}${nextId++}`;

type TempExt = '.wav' | '.txt';
/** tempFile names; the first number is the process that made the file. */
const TEMP_NAME = /^kadro-([1-9]\d*)-[0-9a-z]+-\d+\.(?:wav|txt)$/;
/** This process's temp files not removed yet, including sound still being laid out (no job owns it yet). */
const liveTemps = new Set<string>();

/** A file name in the system's temp folder for something an export needs while it runs. */
function tempFile(ext: TempExt): string {
  const f = path.join(os.tmpdir(), `kadro-${process.pid}-${Date.now().toString(36)}-${nextId++}${ext}`);
  liveTemps.add(f);
  return f;
}

function removeFiles(files: string[]): void {
  for (const f of files) {
    try {
      fs.unlinkSync(f);
      liveTemps.delete(f);
    } catch (e) {
      // Already gone. Any other error (EBUSY: an ffmpeg still holds the file) keeps it listed
      // for killAll and the start-up sweep.
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') liveTemps.delete(f);
    }
  }
}

/** Whether the process `pid` runs (EPERM: it does, but belongs to someone else). */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Removes temp files that Kadro processes left behind: quit or killed during an
 * export, crashed, power lost. A file of a process that still runs (another
 * window, a test instance) is kept unless it is more than a day old. Never
 * throws; reads only names that tempFile writes, and the folders of
 * ffmpegCopy.ts (a copy of ffmpeg.exe left by the neural noise clean-up).
 */
export async function sweepTemps(): Promise<void> {
  const dir = os.tmpdir();
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const folder = FFMPEG_COPY_FOLDER.exec(name);
    const m = folder ?? TEMP_NAME.exec(name);
    if (!m) continue;
    const file = path.join(dir, name);
    if (liveTemps.has(file)) continue;
    try {
      const st = await fs.promises.lstat(file);
      if (folder ? !st.isDirectory() : !st.isFile()) continue;
      if (processAlive(Number(m[1])) && Date.now() - st.mtimeMs <= DAY_MS) continue;
      if (folder) await fs.promises.rm(file, { recursive: true });
      else await fs.promises.unlink(file);
    } catch {
      // gone meanwhile, or still in use
    }
  }
}

// ---------------------------------------------------------------------------
// Decoders

class FrameReader {
  private chunks: Buffer[] = [];
  private buffered = 0;
  private ended = false;
  private waiter: (() => void) | null = null;
  private readonly highWater: number;

  constructor(
    private readonly proc: ChildProcess,
    private readonly frameSize: number,
  ) {
    this.highWater = frameSize * 4;
    const out = proc.stdout!;
    out.on('data', (c: Buffer) => {
      this.chunks.push(c);
      this.buffered += c.length;
      if (this.buffered > this.highWater) out.pause();
      this.wake();
    });
    const finish = () => {
      this.ended = true;
      this.wake();
    };
    out.on('end', finish);
    out.on('close', finish);
    proc.on('error', () => {
      this.ended = true;
      this.wake();
    });
  }

  private wake() {
    const w = this.waiter;
    this.waiter = null;
    w?.();
  }

  async read(): Promise<Buffer | null> {
    while (this.buffered < this.frameSize && !this.ended) {
      await new Promise<void>((r) => (this.waiter = r));
    }
    if (this.buffered < this.frameSize) return null;
    const frame = Buffer.allocUnsafe(this.frameSize);
    let filled = 0;
    while (filled < this.frameSize) {
      const head = this.chunks[0];
      const take = Math.min(head.length, this.frameSize - filled);
      head.copy(frame, filled, 0, take);
      filled += take;
      if (take === head.length) this.chunks.shift();
      else this.chunks[0] = head.subarray(take);
    }
    this.buffered -= this.frameSize;
    if (this.buffered <= this.highWater) this.proc.stdout!.resume();
    return frame;
  }
}

interface Decoder {
  proc: ChildProcess;
  reader: FrameReader;
  /** Frames handed out so far. */
  frames: number;
  /** The end of ffmpeg's log, and its exit code once it is done (null: stopped by a signal). */
  stderr: string;
  exited: Promise<number | null>;
  /** What of ffmpeg's log says that the file broke off (readErrorLines). */
  readErrors: ReturnType<typeof readErrorLines>;
  /** `exited`, waited for once its frames have ended: undefined when it did not come in time (exitWithin). */
  end?: Promise<number | null | undefined>;
}

const decoders = new Map<string, Decoder>();

/**
 * What decoderRead rejects with when a decoder that gave frames stopped before its range was over. The page reads the
 * code (renderer/core/readProblem.ts decoderBreak) and knows the file and the time itself; what follows is for the console.
 *   KADRO_DECODER_BROKE|<exit code, or "signal">|<the end of ffmpeg's log>   it crashed, or something else ended it
 *   KADRO_DECODER_SHORT|<ffmpeg's line>                                      the file broke off (READ_ERRORS); ffmpeg
 *                                                                            itself ended as usual, with exit code 0
 */
const DECODER_BROKE = 'KADRO_DECODER_BROKE';
const DECODER_SHORT = 'KADRO_DECODER_SHORT';

/**
 * setpts expression for a speed curve: the timeline second at which the frame
 * `T - STARTT` seconds into the source is shown. Each segment's speed changes
 * evenly on a log scale, so its source position is an exponential of time and
 * the time is a logarithm of the source position. `src` is that position in the
 * filter: the time since the first frame, or 'T' when second 0 is set already (pictureSeek).
 */
export function warpExpr(segments: WarpSegment[], src = '(T-STARTT)'): string {
  const n = (x: number) => (Math.abs(x) < 1e-9 ? '0' : x.toFixed(9));
  const one = (g: WarpSegment): string => {
    const k = Math.log(g.v1 / g.v0);
    const rel = `(${src}-${n(g.s)})`;
    if (Math.abs(k) < 1e-6) return `${n(g.t)}+${rel}/${n(g.v0)}`;
    return `${n(g.t)}+${n(g.d / k)}*log(1+${rel}*${n(k / (g.v0 * g.d))})`;
  };
  const ends = segmentEnds(segments);
  const last = segments.length - 1;
  // Past the last segment the final speed continues.
  const tail = `${n(segments[last].t + segments[last].d)}+(${src}-${n(ends[last])})/${n(segments[last].v1)}`;
  // Piece i (the tail is piece `segments.length`) covers the source up to ends[i]. ffmpeg parses
  // expressions at most about a hundred levels deep, so the choice is a balanced tree, not a chain.
  const pick = (lo: number, hi: number): string => {
    if (lo === hi) return lo > last ? tail : one(segments[lo]);
    const mid = (lo + hi) >> 1;
    return `if(lt(${src},${n(ends[mid])}),${pick(lo, mid)},${pick(mid + 1, hi)})`;
  };
  return `(${pick(0, segments.length)})/TB`;
}

/** Hardware-accelerated decoding ('auto' falls back to software when unsupported). */
const DECODE_HWACCEL = process.env.VR_DECODE_HWACCEL ?? 'none';

/**
 * A frame rate that is written into filter text: a positive number (numeric
 * text is read as its number, as JS arithmetic did before). Anything else
 * throws, so a value from a project file can never add filters.
 */
function frameRate(v: unknown): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  if (!Number.isFinite(n) || n <= 0) throw new Error('Invalid frame rate');
  return n;
}

export function decoderOpen(spec: DecoderSpec): string {
  // Checked before any file is written or ffmpeg is started.
  const fps = frameRate(spec.fps);
  localInput(spec.path);
  const load = cleanLoad(spec.load);
  const w = Math.max(2, Math.round(spec.width / 2) * 2);
  const h = Math.max(2, Math.round(spec.height / 2) * 2);
  const speed = spec.speed > 0 ? spec.speed : 1;
  // Frames stay in YUV (source colour matrix, limited range): a third of the
  // RGBA size, and the GPU converts them during compositing.
  const format = spec.format === 'yuva420p' || spec.format === 'rgba' ? spec.format : 'yuv420p';
  const usable = usableWarp(spec.warp);
  const from = Math.max(0, spec.sourceIn);
  // Transport and program streams (and the head of an .flv): found and placed by the file's own time stamps, and the
  // first picture track, as the preview's copy takes. Null for any other file and without a clock (a failed probe).
  const byClock = pictureSeek(spec.path, from, spec.clock);
  const vf = [
    ...(byClock ? [byClock.trim, byClock.place] : []),
    usable.length ? `setpts='${warpExpr(usable, byClock ? 'T' : undefined)}'` : `setpts=${byClock ? 'PTS' : '(PTS-STARTPTS)'}/${speed.toFixed(6)}`,
    `fps=${fps}${byClock ? ':start_time=0' : ''}`,
    format === 'rgba' ? `scale=${w}:${h}:flags=bicubic` : `scale=${w}:${h}:flags=bicubic:out_range=tv`,
    `format=${format}`,
  ].join(',');
  const args = ['-hide_banner', '-loglevel', 'error', ...decoderThreadArgs(load)];
  if (DECODE_HWACCEL !== 'none' && format !== 'yuva420p') args.push('-hwaccel', DECODE_HWACCEL);
  // ffmpeg's own VP9 and VP8 decoders drop the alpha plane; libvpx keeps it. Every other codec
  // with alpha (GIF, PNG, ProRes 4444, QuickTime Animation) keeps it with ffmpeg's own decoder,
  // and libvpx cannot read them at all. Without a codec (its probe failed) a WebM is taken for
  // VP9, as every transparent source was before: background-removal copies are VP9 WebM.
  const codec = spec.codec ?? (/\.webm$/i.test(spec.path) ? 'vp9' : undefined);
  if (format === 'yuva420p' && codec === 'vp9') args.push('-c:v', 'libvpx-vp9');
  else if (format === 'yuva420p' && codec === 'vp8') args.push('-c:v', 'libvpx');
  // A long speed curve makes a long filter: it goes in a file, as a command line may hold only 32 000 characters.
  const script = usable.length ? tempFile('.txt') : null;
  if (script) fs.writeFileSync(script, vf);
  args.push(
    ...(byClock?.seek ?? ['-ss', from.toFixed(6)]),
    '-i', spec.path,
    ...(byClock ? ['-map', '0:v:0'] : []),
    '-an', '-sn',
    ...(script ? ['-filter_script:v', script] : ['-vf', vf]),
    '-t', (spec.duration + 2 / fps).toFixed(6),
    '-f', 'rawvideo', '-pix_fmt', format, 'pipe:1',
  );
  const proc = spawn(ffmpegPath(), args, { windowsHide: true });
  applyPriority(proc, load?.priority);
  if (script) proc.on('close', () => removeFiles([script]));
  const dec: Decoder = {
    proc,
    reader: new FrameReader(proc, frameBytes(w, h, format)),
    frames: 0,
    stderr: '',
    readErrors: readErrorLines(spec.path),
    exited: new Promise((resolve) => {
      proc.on('close', (code) => resolve(code));
      proc.on('error', (e) => {
        dec.stderr += `\n${e.message}`;
        resolve(-1);
      });
    }),
  };
  proc.stderr?.on('data', (c: Buffer) => {
    const text = c.toString();
    dec.readErrors.add(text);
    dec.stderr = (dec.stderr + text).slice(-8000);
  });
  const id = newId('dec');
  decoders.set(id, dec);
  return id;
}

/**
 * The next frame, or null once the decoder has no more (its range is over or lies past the end of
 * the file: the layer shows nothing more, as before). A decoder that stopped with an error before
 * its first frame (a codec ffmpeg cannot read, a damaged file) rejects with ffmpeg's message
 * instead, so the export fails rather than leave the layer out without a word. One that stopped after
 * its first frame rejects with DECODER_BROKE or DECODER_SHORT, or the clip would stand still on its last
 * picture in an export that looks finished. A picture that only ends a little before the clip does
 * (shared/smoothCopy.ts usableLength) is no failure: null, and the last picture is held.
 */
export async function decoderRead(id: string): Promise<Buffer | null> {
  const d = decoders.get(id);
  if (!d) return null;
  const frame = await d.reader.read();
  if (frame) {
    d.frames++;
    return frame;
  }
  if (d.frames === 0) {
    const code = await d.exited;
    // Closed meanwhile (decoderClose, killAll): stopped on purpose, nothing to report.
    if (decoders.get(id) === d && code !== 0 && code !== null) throw new Error(tailLog(d.stderr) || `ffmpeg exited with code ${code}`);
    return null;
  }
  if (decoders.get(id) !== d) return null;
  // The frames end before the process does: its exit code is still to come, mostly.
  d.end ??= exitWithin(d.exited);
  const code = await d.end;
  // Closed by Kadro meanwhile (decoderClose, killAll), or no exit code in time: nothing is known to have failed.
  if (decoders.get(id) !== d || code === undefined) return null;
  // null: ended by a signal, and Kadro sends one only in decoderClose, which takes the decoder off the list first.
  if (code !== 0) throw new Error([DECODER_BROKE, code ?? 'signal', tailLog(d.stderr)].join('|'));
  const said = d.readErrors.said();
  if (said) throw new Error([DECODER_SHORT, said].join('|'));
  return null;
}

export function decoderClose(id: string): void {
  const d = decoders.get(id);
  if (!d) return;
  decoders.delete(id);
  d.proc.stdout?.destroy();
  d.proc.kill();
}

// ---------------------------------------------------------------------------
// Encoder jobs

interface Job {
  proc: ChildProcess;
  spec: ExportSpec;
  encoder: string;
  kind: 'export' | 'matte';
  stderr: string;
  exited: Promise<number | null>;
  failed: boolean;
  /** The file at the output's path before the job's ffmpeg started (fileState), or null. */
  before: FileState | null;
  /** The clips on a speed curve whose sound broke off (mixSegments), told with the finished export. */
  soundCuts?: SoundCut[];
}

interface FileState {
  size: number;
  mtimeMs: number;
}

/** Size and time of the file at `file`, or null when there is none. */
function fileState(file: string): FileState | null {
  try {
    const s = fs.statSync(file);
    return s.isFile() ? { size: s.size, mtimeMs: s.mtimeMs } : null;
  } catch {
    return null;
  }
}

const jobs = new Map<string, Job>();
/**
 * exportStart calls still laying out sound, by the export's cancel key (ExportSpec.cancelKey, or
 * a name of its own): exportCancel(key) stops one, killAll stops them all.
 */
const layouts = new Map<string, AbortController>();

/** A sound segment as the mix reads it. */
type MixSegment = AudioSegment & {
  /**
   * The file's sound starts after `sourceIn` (soundLead): the gap up to it stays silent, padded
   * from the seek point, where it would otherwise move to the segment's start.
   */
  late?: boolean;
  /** How the sound is read where the plain seek misses the moment (transport and program streams: soundRead). */
  read?: SoundRead;
  /** Its place inside a group that is mixed first (mixGroups): samples of silence before it, in place of `start`. */
  shift?: number;
};

/**
 * How much sound one ffmpeg command is given. Windows starts no process whose command line has more than 32,766
 * characters (spawn ENAMETOOLONG), and each sound segment costs an input ("-ss … -t … -i <path>") and a filter chain
 * there: from about 150 clips cut from one file no export could start. Beyond these limits the graph goes into a file
 * and the segments are mixed in groups first (fitArgs). The checks lower them to reach every path with small projects.
 */
export const MIX_LIMITS = {
  /** Characters of a command line as commandLength counts them: room is left under what Windows takes. */
  commandLine: 30_000,
  /**
   * The longest command line Windows starts (measured: 32,766 characters start, 32,767 do not). A mix whose command is
   * no longer than that as it stands was exported by one command before there were groups, and still is (fitArgs).
   */
  windowsLine: 32_766,
  /** Sound inputs of one command: ffmpeg opens them all at once, each with a decoder of its own. */
  inputs: 128,
  /**
   * The same when the temp folder has no room for the groups' WAVs (fitArgs): one command needs no such room and gives
   * the same sound, only slower, so it is taken instead of a refusal. 300 is as many as was tried.
   */
  inputsNoRoom: 300,
  /** Inputs of one group that is mixed first, at most (mixGroups takes fewer for a short list). */
  groupInputs: 64,
  /** Volume keys written as a chain of if(), one level each (ffmpeg refuses the chain from 99 keys on); more are written as a tree. */
  chainKeys: 64,
  /**
   * Bytes that stay free on the drive of the temp folder (most often the system's) while the export's WAVs are there:
   * curved clips or a round of groups that would leave less are refused before any of it is written (needTempRoom).
   */
  tempSpare: 50_000_000,
};

/**
 * Characters `args` take on a Windows command line, the space after each counted. Never less than Node writes: it
 * quotes an argument with a space in it, and escapes that argument's quotes and some of its backslashes.
 */
const argsLength = (args: string[]): number => args.reduce((n, a) => n + a.length + 1 + (a === '' || /[ \t"]/.test(a) ? 2 + (a.match(/["\\]/g)?.length ?? 0) : 0), 0);
/** The same for the whole command line of an ffmpeg started with `args`. */
const commandLength = (args: string[]): number => argsLength([ffmpegPath(), ...args]);
/**
 * The command line of an ffmpeg started with `args` as Node writes it, counted to the character, where argsLength
 * rounds up: an argument with a space, a tab or a quote in it gets quotes around it, a backslash before each of its
 * quotes, and a second backslash for each one that stands before a quote or at its end.
 */
const lineLength = (args: string[]): number =>
  [ffmpegPath(), ...args].reduce((n, a) => {
    if (a === '') return n + 3;
    if (!/[ \t"]/.test(a)) return n + a.length + 1;
    let added = 2;
    for (const m of a.matchAll(/(\\*)("|$)/g)) added += m[1].length + m[2].length;
    return n + a.length + added + 1;
  }, -1);

/** A segment's place in the export, in whole milliseconds, as adelay takes it. */
const delayMs = (seg: AudioSegment) => Math.max(0, Math.round(seg.start * 1000));

/**
 * The sample at which adelay puts a delay of `ms` milliseconds at 48 kHz. ffmpeg works it out in single precision
 * (af_adelay: a float delay * sample_rate / 1000), so from 44.7 s on a delay can land a sample or more off its
 * millisecond (2 samples within ten minutes, 16 within an hour). That is the place a clip has in every export;
 * mixGroups keeps it.
 */
const adelaySample = (ms: number): number => Math.trunc(Math.fround(Math.fround(Math.fround(ms) * 48000) / 1000));

/**
 * What the export and the pre-export check reject with for numbers of a clip that cannot be right (a hand-made or
 * damaged project file): a speed that is no number above 0 (atempoChain), and a sound segment of which some number is
 * not a finite number (soundCheck checks them all, exportStart only where in its file the sound is read). The page
 * says them in words: renderer/core/readProblem.ts codedFailure.
 */
const BAD_CLIP_SPEED = 'KADRO_BAD_CLIP_SPEED';
const BAD_SOUND_SEGMENT = 'KADRO_BAD_SOUND_SEGMENT';

/** atempo filters for a clip's speed (each takes 0.5 to 100). Exported for the unit check. */
export function atempoChain(speed: number): string[] {
  // A speed that is no number above 0 (a hand-made or damaged project file) would never leave the loops below.
  if (typeof speed !== 'number' || !Number.isFinite(speed) || speed <= 0) throw new Error(BAD_CLIP_SPEED);
  const parts: string[] = [];
  let s = speed;
  while (s < 0.5) {
    parts.push('atempo=0.5');
    s /= 0.5;
  }
  while (s > 100) {
    parts.push('atempo=100');
    s /= 100;
  }
  if (Math.abs(s - 1) > 1e-4) parts.push(`atempo=${s.toFixed(6)}`);
  return parts;
}

/** Piecewise-linear ffmpeg expression of volume keyframes (t = segment time). */
function volumeExpr(keys: { t: number; v: number }[], scale: number): string {
  const k = [...keys].sort((a, b) => a.t - b.t);
  const n = (x: number) => x.toFixed(6);
  if (k.length > MIX_LIMITS.chainKeys) {
    // Many keys (music ducked under a long recording has thousands): the same pieces with the same numbers, chosen by
    // a balanced tree. The chain below is one level deeper with each key, and ffmpeg refuses it from 99 keys on.
    // Piece i is heard before key i: the first key's level, then the line from key i-1 to key i, at last the last key's level.
    const piece = (i: number): string => {
      if (i === 0 || i === k.length) return n(k[Math.max(0, i - 1)].v);
      const a = k[i - 1];
      const b = k[i];
      return `${n(a.v)}+(${n(b.v - a.v)})*(t-${n(a.t)})/${n(Math.max(1e-6, b.t - a.t))}`;
    };
    const pick = (lo: number, hi: number): string => {
      if (lo === hi) return piece(lo);
      const mid = (lo + hi) >> 1;
      return `if(lt(t,${n(k[mid].t)}),${pick(lo, mid)},${pick(mid + 1, hi)})`;
    };
    return `${n(scale)}*${pick(0, k.length)}`;
  }
  let expr = n(k[k.length - 1].v);
  for (let i = k.length - 2; i >= 0; i--) {
    const a = k[i];
    const b = k[i + 1];
    const span = Math.max(1e-6, b.t - a.t);
    expr = `if(lt(t,${n(b.t)}),${n(a.v)}+(${n(b.v - a.v)})*(t-${n(a.t)})/${n(span)},${expr})`;
  }
  return `${n(scale)}*if(lt(t,${n(k[0].t)}),${n(k[0].v)},${expr})`;
}

/** EQ and compressor matching the preview's Web Audio nodes (RBJ shelves with S=1). */
function audioFxFilters(seg: AudioSegment): string[] {
  const f: string[] = [];
  // Only numbers reach the filter text, printed the way JS prints them (as before:
  // a typed 3.333 dB stays 3.333), so nothing but [0-9.e+-] is ever written.
  const low = eqGain(seg.eq?.low);
  const mid = eqGain(seg.eq?.mid);
  const high = eqGain(seg.eq?.high);
  if (low) f.push(`bass=g=${low}:f=${AUDIO_FX.lowFreq}:t=s:w=1`);
  if (mid) f.push(`equalizer=f=${AUDIO_FX.midFreq}:t=q:w=${AUDIO_FX.midQ}:g=${mid}`);
  if (high) f.push(`treble=g=${high}:f=${AUDIO_FX.highFreq}:t=s:w=1`);
  if (seg.compressor) {
    const threshold = Math.pow(10, AUDIO_FX.compThresholdDb / 20);
    f.push(
      `acompressor=threshold=${threshold.toFixed(5)}:ratio=${AUDIO_FX.compRatio}:attack=${AUDIO_FX.compAttack * 1000}` +
        `:release=${AUDIO_FX.compRelease * 1000}:knee=2:makeup=2`,
    );
  }
  return f;
}

/** ffmpeg's input arguments for one sound segment. */
const soundInput = (seg: MixSegment): string[] => [
  ...(seg.read?.seek ?? soundSeek(seg.path, seg.sourceIn)), '-t', soundLength(seg.read, seg.sourceDuration).toFixed(6), '-i', seg.path,
];

/** Inputs and a filter graph that mixes all audio segments into [aout]. */
export function audioGraph(segments: MixSegment[], firstInput: number, total: number) {
  const inputs: string[] = [];
  const chains: string[] = [];
  const labels: string[] = [];
  segments.forEach((seg, i) => {
    const idx = firstInput + i;
    inputs.push(...soundInput(seg));
    // Sound that starts later in the file than the segment keeps its place: aresample fills the
    // gap from the seek point with silence (first_pts) before asetpts sets the start to 0.
    const f = [...soundSkip(seg.read), seg.late ? 'aresample=48000:async=1:first_pts=0' : 'aresample=48000', 'aformat=sample_fmts=fltp:channel_layouts=stereo', ...atempoChain(seg.speed), 'asetpts=PTS-STARTPTS'];
    f.push(...audioFxFilters(seg));
    if (seg.volumeKeys?.length) f.push(`volume='${volumeExpr(seg.volumeKeys, seg.volume)}':eval=frame`);
    else if (Math.abs(seg.volume - 1) > 1e-4) f.push(`volume=${seg.volume.toFixed(4)}`);
    // An unknown shape name plays as linear, as in the preview (fadeShape).
    if (seg.fadeIn > 0) f.push(`afade=t=in:st=0:d=${seg.fadeIn.toFixed(4)}:curve=${FFMPEG_FADE[fadeCurveOf(seg.fadeInCurve) ?? 'linear']}`);
    if (seg.fadeOut > 0) {
      f.push(`afade=t=out:st=${Math.max(0, seg.duration - seg.fadeOut).toFixed(4)}:d=${seg.fadeOut.toFixed(4)}:curve=${FFMPEG_FADE[fadeCurveOf(seg.fadeOutCurve) ?? 'linear']}`);
    }
    f.push(`atrim=0:${seg.duration.toFixed(6)}`);
    // Inside a group mixed first the delay is given in samples ("S").
    const delay = seg.shift ?? delayMs(seg);
    if (delay > 0) f.push(`adelay=${delay}${seg.shift === undefined ? '' : 'S'}:all=1`);
    chains.push(`[${idx}:a]${f.join(',')}[a${i}]`);
    labels.push(`[a${i}]`);
  });
  if (segments.length === 0) {
    inputs.push('-f', 'lavfi', '-t', total.toFixed(6), '-i', 'anullsrc=r=48000:cl=stereo');
    chains.push(`[${firstInput}:a]apad[aout]`);
  } else if (segments.length === 1) {
    if (delayMs(segments[0]) > 0) {
      // adelay pads before the clip's first sound reaches it (MP4, MKV and WebM sources, a slowed
      // clip) and gives that padding no timestamps: none, then counted on from none. Only its first
      // frame (2048 samples) reached the AAC and MP3 encoders: the rest became a gap in the MP4's
      // timestamps, or was lost in an MP3, so anything that reads the samples in order (players,
      // Kadro's own import) heard the clip that much early, and the sound track ended before the
      // picture. With no sound at all in the clip's range (the file's sound ends
      // earlier or starts later, the file is shorter), apad carried on from those for ever, and an
      // MP4/HEVC export never ended. Every frame without a usable timestamp (the padding, and apad's
      // frames after it when no sound came) gets its sample count, which is where it is in the
      // sound; every frame that has one keeps it. So WAV and MOV exports stay the same to the byte,
      // WebM's sound too, and so does any export whose padding had timestamps or was one frame.
      // Rounded: asetpts keeps only the whole part, and N/SR/TB in floating point comes out just
      // under N for some N (from a lead of 128.128 s on), a timestamp one sample back.
      chains.push(`${labels[0]}apad,asetpts='if(gte(PTS,0),PTS,round(N/SR/TB))'[aout]`);
    } else {
      chains.push(`${labels[0]}apad[aout]`);
    }
  } else {
    // amix takes the timing of its output from its first input and waits for it: a first clip
    // with no sound in its range (its track ended earlier or starts later, the file is shorter)
    // gave none, and the encoder stopped reading frames. Silence for the whole export goes first
    // instead (after the clips' inputs, so theirs keep their numbers); with normalize=0 it adds
    // only zeros, so the mix is the same.
    const base = firstInput + segments.length;
    inputs.push('-f', 'lavfi', '-t', total.toFixed(6), '-i', 'anullsrc=r=48000:cl=stereo');
    chains.push(`[${base}:a]${labels.join('')}amix=inputs=${labels.length + 1}:normalize=0:dropout_transition=0,apad[aout]`);
  }
  return { inputs, filter: chains.join(';') };
}

type Quality = ExportSpec['quality'];
const pick = (q: Quality, high: number | string, medium: number | string, low: number | string) =>
  String(q === 'high' ? high : q === 'medium' ? medium : low);

function chooseEncoder(spec: ExportSpec, available: HwEncoder[]): HwEncoder | null {
  if (spec.encoder === 'cpu') return null;
  if (spec.encoder === 'auto') return (['nvenc', 'qsv', 'amf'] as HwEncoder[]).find((e) => available.includes(e)) ?? null;
  return available.includes(spec.encoder) ? spec.encoder : null;
}

/** Rate-control arguments for a target bitrate (Mbit/s): average, 1.5x peak, 2x buffer. */
function bitrateArgs(mbps: number): string[] {
  const k = (x: number) => `${Math.max(100, Math.round(mbps * x * 1000))}k`;
  return ['-b:v', k(1), '-maxrate', k(1.5), '-bufsize', k(2)];
}

/** Encoder arguments for H.264/HEVC on the GPU or the CPU. */
function videoCodecArgs(codec: 'h264' | 'hevc', hw: HwEncoder | null, q: Quality, bitrate?: number, shift?: number): string[] {
  const hevc = codec === 'hevc';
  if (bitrate) {
    switch (hw) {
      case 'nvenc':
        return ['-c:v', `${codec}_nvenc`, '-preset', pick(q, 'p6', 'p5', 'p3'), '-tune', 'hq', '-rc', 'vbr', ...bitrateArgs(bitrate), '-spatial-aq', '1'];
      case 'qsv':
        return ['-c:v', `${codec}_qsv`, '-preset', pick(q, 'slow', 'medium', 'faster'), ...bitrateArgs(bitrate), '-look_ahead', '0'];
      case 'amf':
        return ['-c:v', `${codec}_amf`, '-quality', pick(q, 'quality', 'balanced', 'speed'), '-rc', 'vbr_peak', ...bitrateArgs(bitrate)];
      default:
        return [
          '-c:v', hevc ? 'libx265' : 'libx264',
          '-preset', shiftPreset(hevc ? pick(q, 'fast', 'faster', 'veryfast') : pick(q, 'medium', 'faster', 'veryfast'), shift),
          ...bitrateArgs(bitrate),
        ];
    }
  }
  switch (hw) {
    case 'nvenc':
      return ['-c:v', `${codec}_nvenc`, '-preset', pick(q, 'p6', 'p5', 'p3'), '-tune', 'hq', '-rc', 'vbr',
        '-cq', hevc ? pick(q, 21, 26, 31) : pick(q, 19, 23, 28), '-b:v', '0', '-spatial-aq', '1'];
    case 'qsv':
      return ['-c:v', `${codec}_qsv`, '-preset', pick(q, 'slow', 'medium', 'faster'),
        '-global_quality', hevc ? pick(q, 22, 26, 31) : pick(q, 20, 24, 29), '-look_ahead', '0'];
    case 'amf': {
      const qp = Number(hevc ? pick(q, 22, 26, 31) : pick(q, 19, 23, 28));
      return ['-c:v', `${codec}_amf`, '-quality', pick(q, 'quality', 'balanced', 'speed'), '-rc', 'cqp',
        '-qp_i', String(qp), '-qp_p', String(qp + 2), '-qp_b', String(qp + 4)];
    }
    default:
      return hevc
        ? ['-c:v', 'libx265', '-preset', shiftPreset(pick(q, 'fast', 'faster', 'veryfast'), shift), '-crf', pick(q, 20, 25, 30)]
        : ['-c:v', 'libx264', '-preset', shiftPreset(pick(q, 'medium', 'faster', 'veryfast'), shift), '-crf', pick(q, 17, 21, 25)];
  }
}

const BT709 = ['-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv'];

function buildArgs(spec: ExportSpec, hwAvailable: HwEncoder[]): { args: string[]; encoder: string } {
  const hasVideo = !['mp3', 'wav'].includes(spec.format);
  const hasAudio = spec.format !== 'gif';
  const yuvInput = hasVideo && spec.pixelFormat === 'yuv420p' && spec.format !== 'gif';
  const args = ['-hide_banner', '-loglevel', 'error', '-y', ...graphThreadArgs(spec.load)];
  const filters: string[] = [];
  let encoder: string = spec.format;

  if (hasVideo) {
    args.push('-f', 'rawvideo', '-pix_fmt', yuvInput ? 'yuv420p' : 'rgba', '-s', `${spec.width}x${spec.height}`, '-r', String(spec.fps));
    if (yuvInput) args.push(...BT709);
    args.push('-i', 'pipe:0');
    if (spec.format === 'gif') {
      // RGBA readback rows are bottom-up.
      filters.push('[0:v]vflip,split[g0][g1];[g0]palettegen=stats_mode=diff[pal];[g1][pal]paletteuse=dither=bayer:bayer_scale=4[vout]');
    } else if (yuvInput) {
      filters.push('[0:v]null[vout]');
    } else {
      filters.push('[0:v]vflip,scale=out_color_matrix=bt709:out_range=tv[vout]');
    }
  }
  if (hasAudio) {
    const g = audioGraph(spec.audio, hasVideo ? 1 : 0, spec.duration);
    args.push(...g.inputs);
    filters.push(g.filter);
  }
  args.push('-filter_complex', filters.join(';'));
  if (hasVideo) args.push('-map', '[vout]');
  if (hasAudio) args.push('-map', '[aout]');

  const q = spec.quality;
  const audioRate = (fallback: number) => `${Math.round(spec.audioBitrate && spec.audioBitrate > 0 ? spec.audioBitrate : fallback)}k`;
  switch (spec.format) {
    case 'mp4':
    case 'mp4-hevc': {
      const codec = spec.format === 'mp4' ? 'h264' : 'hevc';
      const hw = chooseEncoder(spec, hwAvailable);
      const codecArgs = videoCodecArgs(codec, hw, q, spec.bitrate, spec.load?.presetShift);
      encoder = codecArgs[1];
      args.push(...codecArgs, ...encoderThreadArgs(encoder, spec.load), '-pix_fmt', 'yuv420p', ...BT709);
      if (codec === 'hevc') args.push('-tag:v', 'hvc1');
      args.push('-c:a', 'aac', '-b:a', audioRate(192), '-movflags', '+faststart');
      break;
    }
    case 'webm':
      encoder = 'libvpx-vp9';
      args.push('-c:v', 'libvpx-vp9', ...(spec.bitrate ? bitrateArgs(spec.bitrate) : ['-b:v', '0', '-crf', pick(q, 28, 32, 38)]), '-row-mt', '1', '-tile-columns', '2',
        '-deadline', q === 'low' ? 'realtime' : 'good', '-cpu-used', spec.load?.presetShift ? String(shiftCpuUsed(Number(pick(q, 3, 5, 8)), spec.load.presetShift, q === 'low')) : pick(q, 3, 5, 8), ...encoderThreadArgs('libvpx-vp9', spec.load),
        '-pix_fmt', 'yuv420p', ...BT709, '-c:a', 'libopus', '-b:a', audioRate(160));
      break;
    case 'mov-prores':
      encoder = 'prores_ks';
      args.push('-c:v', 'prores_ks', '-profile:v', pick(q, 3, 2, 0), ...encoderThreadArgs('prores_ks', spec.load), '-pix_fmt', 'yuv422p10le', ...BT709, '-c:a', 'pcm_s16le');
      break;
    case 'gif':
      args.push('-loop', '0');
      break;
    case 'mp3':
      args.push('-c:a', 'libmp3lame', '-b:a', audioRate(q === 'high' ? 320 : q === 'medium' ? 192 : 128));
      break;
    case 'wav':
      args.push('-c:a', 'pcm_s16le');
      break;
  }
  args.push('-t', spec.duration.toFixed(6), spec.outPath);
  return { args, encoder };
}

/**
 * The export's sound segments as the mix reads them: where the sound of each file read without a curve starts (late),
 * and the sound of each clip on a speed curve laid out first into a WAV of its own (listed in `temps`; the caller
 * removes them). Such a clip whose file broke off is listed in `cuts`: it has no sound from there on. Throws
 * 'cancelled' once `signal` is aborted, and tempFull, before anything is written, when the temp folder has no room for
 * the curved clips' WAVs.
 */
async function mixSegments(segments: AudioSegment[], temps: string[], cuts: SoundCut[], signal: AbortSignal, priority?: LoadPriority): Promise<MixSegment[]> {
  // Each curved clip's WAV is as long as the clip, however short its file, and all of them are there at once. The
  // lengths come from the project file: one of 10,000,000 s (a hand-made or damaged file) would write 3.8 TB, until
  // the drive is full. A length that is no number adds nothing to the sum; renderWarped refuses such a clip.
  needTempRoom(segments.reduce((sum, seg) => sum + (usableWarp(seg.warp).length ? Math.max(0, seg.duration * WAV_BYTES || 0) : 0), 0));
  // Where the sound of each file read without a curve starts.
  const plain = segments.filter((seg) => usableWarp(seg.warp).length === 0).map((seg) => seg.path);
  const leads = await soundLeads(plain);
  if (signal.aborted) throw new Error('cancelled');
  const audio: MixSegment[] = [];
  for (const seg of segments) {
    const warp = usableWarp(seg.warp);
    if (warp.length === 0) {
      const read = await soundRead(seg.path, seg.sourceIn);
      audio.push({ ...seg, late: (leads.get(seg.path) ?? 0) - seg.sourceIn > LATE_SOUND, ...(read ? { read } : {}) });
      continue;
    }
    const file = tempFile('.wav');
    temps.push(file);
    let heard: boolean;
    const own: number[] = [];
    try {
      heard = await renderWarped({ path: seg.path, sourceIn: seg.sourceIn, warp, from: seg.warpFrom ?? 0, duration: seg.duration }, file, signal, priority, (at) => own.push(at));
    } catch (e) {
      // Told by its place in the export, which only this function knows.
      if (e instanceof SoundBroke) throw new Error([SOUND_BROKE, seg.path, (seg.start + e.at).toFixed(3), e.said].join('|'));
      throw warpFailure(e, file);
    }
    if (signal.aborted) throw new Error('cancelled');
    for (const at of own) {
      // Broken off because the file is gone (a drive taken out), not damaged.
      if (!fs.existsSync(seg.path)) throw new Error([SOUND_GONE, seg.path].join('|'));
      cuts.push({ path: seg.path, at: seg.start + at });
    }
    // No sound in that stretch of the file: nothing to mix (the mix is padded with silence), as for the clip without a curve.
    if (!heard) continue;
    const { warp: _warp, warpFrom: _from, ...rest } = seg;
    audio.push({ ...rest, path: file, sourceIn: 0, sourceDuration: seg.duration, speed: 1, late: false });
  }
  return audio;
}

/** KADRO_SOUND_GONE|<path>: the sound of a clip on a speed curve broke off and its file is no longer there (mixSegments). */
const SOUND_GONE = 'KADRO_SOUND_GONE';

/** Bytes a second of a curved clip's or a group's WAV takes: 48 kHz, two channels, four bytes a sample. */
const WAV_BYTES = 48000 * 2 * 4;

/** Free bytes on the drive of the temp folder; null where the system does not tell. */
function tempFree(): number | null {
  try {
    const s = fs.statfsSync(os.tmpdir());
    return s.bavail * s.bsize;
  } catch {
    return null;
  }
}

/**
 * The errors of an export (or of the check before it) whose sound could not be put into the temp folder: the sound of a
 * clip on a speed curve (mixSegments), and what a long mix writes there (fitArgs, mixGroups). Each message is a code and
 * its facts with "|" between them, a character no Windows path holds:
 *   KADRO_TEMP_NO_SPACE|<folder>|<MB needed>|<MB free>   refused before the curved clips are laid out or a round of
 *                                                        groups is started (needTempRoom)
 *   KADRO_TEMP_UNWRITABLE|<folder>|<reason>              a file could not be opened or written on; the reason, in
 *                                                        ffmpeg's or the system's words, is for the console only
 * renderer/core/readProblem.ts codedFailure reads them and says them in the user's language. ffmpeg's own lines about
 * a group's WAV ("Error opening output …: Permission denied", "Error writing trailer: No space left on device") are
 * not passed on: the page takes them for the export's own file (writeProblemOf there) and would name that file, on
 * another disk, as the one that could not be written.
 */
const TEMP_NO_SPACE = 'KADRO_TEMP_NO_SPACE';
const TEMP_UNWRITABLE = 'KADRO_TEMP_UNWRITABLE';
const tempFull = (needMb: number, freeMb: number): Error => new Error([TEMP_NO_SPACE, os.tmpdir(), needMb, freeMb].join('|'));
const tempFailure = (reason: string): Error => new Error([TEMP_UNWRITABLE, os.tmpdir(), reason].join('|'));

/**
 * Throws tempFull when `bytes` more in the temp folder would leave less than MIX_LIMITS.tempSpare free there. Where the
 * system does not tell what is free, nothing is refused.
 */
function needTempRoom(bytes: number): void {
  const free = bytes > 0 ? tempFree() : null;
  if (free === null || bytes + MIX_LIMITS.tempSpare <= free) return;
  // The page reads the figure as digits alone: past MAX_SAFE_INTEGER it could be printed as "3.8e+299" or "Infinity".
  throw tempFull(Math.min(Number.MAX_SAFE_INTEGER, Math.ceil((bytes + MIX_LIMITS.tempSpare) / 1e6)), Math.floor(free / 1e6));
}

/** ffmpeg's words for the system's errors that a temp file fails with. */
const ERRNO_WORDS: Record<string, string> = { ENOSPC: 'No space left on device', EACCES: 'Permission denied', EPERM: 'Operation not permitted', ENOENT: 'No such file or directory' };

/** The system's error `err` for a temp file, as tempFailure tells it. */
const tempErrno = (err: NodeJS.ErrnoException): Error => tempFailure(ERRNO_WORDS[err.code ?? ''] ?? err.message);

/** Writes a filter graph into the temp file `file`; a folder that does not take it is told as tempFailure tells it. */
function writeTemp(file: string, text: string): void {
  try {
    fs.writeFileSync(file, text);
  } catch (e) {
    throw tempErrno(e as NodeJS.ErrnoException);
  }
}

/**
 * The error `e` of laying out a curved clip into the temp WAV `file`: tempFailure when it is the system's error for
 * that file (renderWarped names the file in it); any other (ffmpeg's words, a code, 'cancelled') as it is.
 */
function warpFailure(e: unknown, file: string): unknown {
  return e instanceof Error && typeof (e as NodeJS.ErrnoException).code === 'string' && e.message.includes(file) ? tempErrno(e) : e;
}

/** ffmpeg's lines for an output it could not go on writing; the only output of a group run is its WAV. */
const WRITE_FAILED = /packet to the muxer|Error muxing a packet|Error writing trailer|Error closing file/;

/**
 * The error of a group run that ended with `code`: the end of ffmpeg's log (a source it could not read is named there),
 * but tempFailure when what failed is the group's own file `wav`.
 */
function groupFailure(stderr: string, wav: string, code: number | null): Error {
  const own = stderr.split(/\r?\n/).filter((l) => l.includes(`Error opening output ${wav}:`) || WRITE_FAILED.test(l));
  if (own.length === 0) return new Error(tailLog(stderr) || `ffmpeg exited with code ${code}`);
  // The system's reason ends such a line ("…: No space left on device"); not each of them has one.
  return tempFailure(own.map((l) => /: ([^:]+)$/.exec(l.trim())?.[1]).find((reason) => reason) ?? 'Write error');
}

/** The command that mixes one group's `inputs` into the file `wav` (float samples: nothing is rounded on the way), its graph read from `script`. */
const groupArgs = (inputs: string[], script: string, wav: string, length: number): string[] => [
  '-hide_banner', '-loglevel', 'error', '-y', ...inputs, '-filter_complex_script', script,
  '-map', '[aout]', '-c:a', 'pcm_f32le', '-ar', '48000', '-ac', '2', '-rf64', 'auto', '-t', length.toFixed(6), wav,
];

/**
 * One round of mixing first: the segments in order of their start, in groups of up to MIX_LIMITS.groupInputs (fewer
 * for a short list, and when their paths are long: a group's command line has the same limit), each group mixed by an ffmpeg of its own into
 * a temp WAV that covers only the group's stretch of the export. Returns the list with each group's WAV in place of
 * its segments. Nothing is heard of it: the WAV starts at the group's first segment and is delayed by that segment's
 * milliseconds, as the segment itself would be; the others are delayed inside it by the samples that lie between
 * their place and the first one's in an export made by one command (adelaySample; the difference of their
 * milliseconds would be a sample or more off from 44.7 s on). So every sample lands where one command puts it, and
 * with normalize=0 amix only adds (sound that overlaps across two groups is added in another order, which can move
 * the last bit of a float sample). Throws 'cancelled' once `signal` is aborted, the end of ffmpeg's log when a group
 * cannot be mixed, tempFull when the temp folder has no room for the round's WAVs (found before any is written) and
 * tempFailure when it does not take them; the files are listed in `temps` first, so the caller removes them either way.
 */
async function mixGroups(list: MixSegment[], total: number, temps: string[], signal: AbortSignal, priority?: LoadPriority): Promise<MixSegment[]> {
  const sorted = [...list].sort((a, b) => delayMs(a) - delayMs(b));
  // ffmpeg's work on a group grows with its inputs times its length, its work on the mix of the groups with their
  // number: about the square root of the count for each keeps the two together smallest. Measured on 300 clips of a
  // 20-minute recording: 8.5 s of processor time in groups of 18 against 21 s in groups of 64, all of it before the
  // export itself can start.
  const size = Math.min(MIX_LIMITS.groupInputs, Math.max(2, Math.ceil(Math.sqrt(sorted.length))));
  // The whole round is laid out before any of it is mixed: the room its WAVs need is known before the first is written.
  type Group = { members: MixSegment[]; startMs: number; length: number; wav: string; script: string };
  const round: (Group | MixSegment)[] = [];
  for (let i = 0; i < sorted.length; ) {
    const first = sorted[i];
    const startMs = delayMs(first);
    const startSample = adelaySample(startMs);
    const wav = tempFile('.wav');
    const script = tempFile('.txt');
    temps.push(wav, script);
    const members: MixSegment[] = [];
    let end = 0;
    let room = MIX_LIMITS.commandLine - commandLength(groupArgs(audioGraph([], 0, total).inputs, script, wav, total));
    for (; i < sorted.length && members.length < size; i++) {
      const cost = argsLength(soundInput(sorted[i]));
      if (members.length && cost > room) break;
      room -= cost;
      const shift = adelaySample(delayMs(sorted[i])) - startSample;
      members.push({ ...sorted[i], shift });
      end = Math.max(end, shift / 48000 + sorted[i].duration);
    }
    if (members.length === 1) {
      // Nothing to mix it with: it stands for itself.
      removeFiles([wav, script]);
      round.push(first);
      continue;
    }
    // Up to the group's last sound, and no further than the export's end. A millisecond more, so that rounding the
    // length never costs the last sample; what it adds is silence.
    round.push({ members, startMs, length: Math.max(0, Math.min(end, total - startSample / 48000)) + 0.001, wav, script });
  }
  // The most this round adds to the temp folder: each WAV as it is written, less the files of this export that it
  // holds from then on (they go as soon as their group is mixed). The sound takes 23 MB a minute there, 1.4 GB an
  // hour, on the system's drive as a rule, where the export itself may go to another: a drive that fills up while a
  // group is written fails the export late, and every other program with it.
  let held = 0;
  let most = 0;
  for (const g of round) {
    if (!('members' in g)) continue;
    held += g.length * WAV_BYTES;
    most = Math.max(most, held);
    for (const seg of g.members) if (temps.includes(seg.path)) held -= fileState(seg.path)?.size ?? 0;
  }
  needTempRoom(most);
  const out: MixSegment[] = [];
  for (const g of round) {
    if (!('members' in g)) {
      out.push(g);
      continue;
    }
    const graph = audioGraph(g.members, 0, g.length);
    writeTemp(g.script, graph.filter);
    if (signal.aborted) throw new Error('cancelled');
    const r = await run(ffmpegPath(), groupArgs(graph.inputs, g.script, g.wav, g.length), { signal, priority });
    if (signal.aborted) throw new Error('cancelled');
    if (r.code !== 0) throw groupFailure(r.stderr, g.wav, r.code);
    // Files of this export that are now inside the group's WAV (the sound of a curved clip, the WAVs of an earlier
    // round) go at once: a long export would otherwise keep every round's copy of its sound until it ends.
    removeFiles([g.script, ...g.members.map((seg) => seg.path).filter((file) => temps.includes(file))]);
    out.push({ path: g.wav, sourceIn: 0, sourceDuration: g.length, speed: 1, start: g.startMs / 1000, duration: g.length, volume: 1, fadeIn: 0, fadeOut: 0, late: false });
  }
  return out;
}

/**
 * The arguments `build` makes of the mix `audio`, as Windows can start them. A mix that fits one command line gets
 * exactly the arguments it always had. A longer one has its graph written into a temp file (-filter_complex_script;
 * ffmpeg reads the same text from it), and when its inputs alone are too many or too long, its segments are mixed in
 * groups first (mixGroups), round after round, until the rest fits. When the temp folder has no room for the first
 * round, a mix of up to MIX_LIMITS.inputsNoRoom inputs that fits one command with its graph in a file is made by that
 * command after all. Every file made is listed in `temps`.
 */
async function fitArgs(audio: MixSegment[], build: (audio: MixSegment[]) => string[], total: number, temps: string[], signal: AbortSignal, priority?: LoadPriority): Promise<string[]> {
  const fits = (a: string[]) => commandLength(a) < MIX_LIMITS.commandLine;
  let args = build(audio);
  // No graph, no sound to shorten: whatever its length, the command is left as it is.
  if (!args.includes('-filter_complex')) return args;
  // A command that Windows starts as it stands stays one command, however many inputs it has: such a mix was exported
  // so before there were groups (up to 173 clips cut from a file with a short path). Mixed in groups it would begin to
  // need room in the temp folder and fail without it, and where its sound overlaps the last bit of a sample could change.
  const asBefore = lineLength(args) <= MIX_LIMITS.windowsLine;
  if ((asBefore || audio.length <= MIX_LIMITS.inputs) && fits(args)) return args;
  const script = tempFile('.txt');
  temps.push(script);
  const scripted = (a: string[]) => {
    const at = a.indexOf('-filter_complex');
    return [...a.slice(0, at), '-filter_complex_script', script, ...a.slice(at + 2)];
  };
  // The refusal of the first round for lack of room, while one command goes on without the groups.
  let refused: Error | null = null;
  for (let list = audio; !asBefore && (list.length > MIX_LIMITS.inputs || !fits(scripted(args))); ) {
    let next: MixSegment[];
    try {
      next = await mixGroups(list, total, temps, signal, priority);
    } catch (e) {
      // Only the first round: nothing has been mixed or removed yet, so every input of the whole mix is still there.
      if (list !== audio || audio.length > MIX_LIMITS.inputsNoRoom || !fits(scripted(args)) || !(e instanceof Error) || !e.message.startsWith(TEMP_NO_SPACE)) throw e;
      refused = e;
      break;
    }
    // No two segments fit one group (paths of thousands of characters): left as it is, and the start says why.
    if (next.length === list.length) break;
    list = next;
    args = build(list);
  }
  if (fits(args)) return args;
  // Its inputs alone are that long (paths of a thousand characters): the graph file would not help, and Windows starts it.
  if (asBefore && !fits(scripted(args))) return args;
  try {
    // No line break at the end: the file's text is the graph, to the character.
    writeTemp(script, args[args.indexOf('-filter_complex') + 1]);
  } catch (e) {
    // A temp folder that takes no file (full, or not to be written) does not stop a command that starts without one.
    if (asBefore) return args;
    // No room for the groups and none for the graph either: the refusal, which has the figures.
    throw refused ?? e;
  }
  return scripted(args);
}

/** The numbers of a sound segment that the mix's arguments are made from. */
const segmentNumbers = (seg: AudioSegment): unknown[] => [seg.sourceIn, seg.sourceDuration, seg.speed, seg.start, seg.duration, seg.volume];

/**
 * A timestamp for every frame of the check's own chain, as audioGraph gives a delayed single clip: the sample count
 * where a frame has none. A single clip with no sound in its range reaches [aout] as apad's frames without timestamps
 * (the export's encoder counts those itself); silencedetect then told its silence at "NOPTS" and at a time far below
 * zero, and the lead was right only by the way those lines happen to be read.
 */
const COUNTED_PTS = "asetpts='if(gte(PTS,0),PTS,round(N/SR/TB))'";

/**
 * The pre-export check's sound pass: the export's own mix (mixSegments + audioGraph, as exportStart
 * builds it) through silencedetect and a loudness meter into ffmpeg's null output. Nothing is written but temp files:
 * the WAVs of curved clips, and for a long mix what the export writes for it too (fitArgs: the graph file, the groups'
 * WAVs and graph files), all removed at the end. Aborting `signal` kills ffmpeg and throws 'cancelled'.
 */
export async function soundCheck(spec: SoundCheckSpec, signal: AbortSignal): Promise<SoundCheck> {
  const duration = Math.max(0.05, Number(spec.duration) || 0);
  // No sound in the export at all: nothing to run.
  if (!spec.audio.length) return { lufs: -Infinity, lead: duration, meter: 'none' };
  for (const seg of spec.audio) {
    localInput(seg.path);
    // This runs in the main process: a segment whose numbers are not numbers (a hand-made or damaged project file) is
    // refused before anything is built from them.
    if (!segmentNumbers(seg).every((n) => typeof n === 'number' && Number.isFinite(n))) throw new Error(BAD_SOUND_SEGMENT);
  }
  const temps: string[] = [];
  const cuts: SoundCut[] = [];
  try {
    const audio = await mixSegments(spec.audio, temps, cuts, signal);
    if (!audio.length) return { lufs: -Infinity, lead: duration, meter: 'none' };
    const meter = meterFilter(duration);
    // As many clips as the export itself takes: the same graph file and groups (fitArgs).
    const args = await fitArgs(
      audio,
      (a) => {
        const g = audioGraph(a, 0, duration);
        return ['-hide_banner', '-nostats', ...g.inputs, '-filter_complex', `${g.filter};[aout]${COUNTED_PTS},${SILENCE_FILTER},${meter}[chk]`, '-map', '[chk]', '-t', duration.toFixed(6), '-f', 'null', '-'];
      },
      duration,
      temps,
      signal,
    );
    // run keeps only the end of a long log (the meter's report is there); the first silence is told earlier, after the
    // inputs are listed, however long that list is, so silencedetect's own lines are picked out as the log arrives.
    const silence = silenceLines();
    const r = await run(ffmpegPath(), args, { signal, onStderr: silence.add });
    if (signal.aborted) throw new Error('cancelled');
    const lufs = parseMeter(r.stderr);
    if (lufs === null) throw new Error(tailLog(r.stderr) || 'Sound check failed');
    return { lufs, lead: leadingSilence(silence.text(), duration), meter: meter.startsWith('loudnorm') ? 'loudnorm' : 'ebur128', ...(cuts.length ? { cuts } : {}) };
  } catch (e) {
    throw signal.aborted ? new Error('cancelled') : e;
  } finally {
    removeFiles(temps);
  }
}

/** soundLead of each of `files`, probed four at a time. */
async function soundLeads(files: string[]): Promise<Map<string, number>> {
  const todo = [...new Set(files)];
  const leads = new Map<string, number>();
  const next = async (): Promise<void> => {
    for (let f = todo.shift(); f !== undefined; f = todo.shift()) leads.set(f, await soundLead(f));
  };
  await Promise.all([next(), next(), next(), next()]);
  return leads;
}

/**
 * The message exportStart rejects with when the output's path is a folder. ffmpeg cannot write
 * there either, but on Windows it says only "Permission denied", which would be told as no right
 * to write; renderer/core/readProblem.ts writeProblemOf tells it as a name to change.
 */
const OUTPUT_IS_FOLDER = 'KADRO_OUTPUT_IS_FOLDER';

/** True when `file` is a folder (a path field can name one). */
function isFolder(file: string): boolean {
  try {
    return fs.statSync(file).isDirectory();
  } catch {
    return false;
  }
}

export async function exportStart(spec: ExportSpec): Promise<string> {
  // Settings → Performance, checked: only numbers and known words reach ffmpeg's arguments.
  const load = cleanLoad(spec.load);
  // Every file the sound is read from, checked before anything is laid out or started (a GIF has no sound).
  if (spec.format !== 'gif') for (const seg of spec.audio) localInput(seg.path);
  // Where in its file each sound is read, in numbers (a hand-made or damaged project file may have text there). Only
  // that: text in a volume, a fade or a start drops out of the filters, and a speed is refused where its filter is made.
  // A clip on a curve is read along the curve, not for sourceDuration.
  const placed = (seg: AudioSegment) => Number.isFinite(seg.sourceIn) && (Number.isFinite(seg.sourceDuration) || usableWarp(seg.warp).length > 0);
  if (spec.format !== 'gif' && !spec.audio.every(placed)) throw new Error(BAD_SOUND_SEGMENT);
  // So is the output: a folder of that name, said before any sound is laid out.
  if (isFolder(spec.outPath)) throw new Error(OUTPUT_IS_FOLDER);
  // The sound of each clip on a speed curve is laid out first, into a file of its own.
  const temps: string[] = [];
  const abort = new AbortController();
  // Under the page's key, exportCancel reaches the layout before there is a job id.
  const key = typeof spec.cancelKey === 'string' && spec.cancelKey ? spec.cancelKey : newId('layout');
  layouts.set(key, abort);
  try {
    // A GIF reads no sound (buildArgs mixes none for it).
    const cuts: SoundCut[] = [];
    const audio = spec.format === 'gif' ? [] : await mixSegments(spec.audio, temps, cuts, abort.signal, load?.priority);
    // Only these exports can use a GPU encoder; the others do not wait for its test (up to 15 s when it hangs).
    const mayUseGpu = (spec.format === 'mp4' || spec.format === 'mp4-hevc') && spec.encoder !== 'cpu';
    const hw = mayUseGpu ? await hwEncoders() : [];
    if (abort.signal.aborted) throw new Error('cancelled');
    let encoder: string = spec.format;
    const build = (a: MixSegment[]) => {
      const b = buildArgs({ ...spec, audio: a, load }, hw);
      encoder = b.encoder;
      return b.args;
    };
    // Hundreds of clips with sound do not fit one command line: their graph goes into a file, or they are mixed in groups first.
    const args = await fitArgs(audio, build, spec.duration, temps, abort.signal, load?.priority);
    const id = startJob(args, spec.outPath, encoder, temps, 'export', load?.priority);
    if (cuts.length) jobs.get(id)!.soundCuts = cuts;
    return id;
  } catch (e) {
    removeFiles(temps);
    // Stopped by exportCancel or killAll (the page or the process is going away): that is the reason, whatever broke on the way.
    throw abort.signal.aborted ? new Error('cancelled') : e;
  } finally {
    if (layouts.get(key) === abort) layouts.delete(key);
  }
}

/**
 * Bakes grey matte frames (sent with exportFrame) into a VP9 WebM with alpha:
 * the source range keeps its full resolution, the matte is scaled up to it.
 */
export function matteStart(spec: MatteSpec): string {
  // Checked before ffmpeg is started: ffmpeg sets up these filters before it opens any input.
  const fps = frameRate(spec.fps);
  localInput(spec.source);
  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-ss', spec.sourceIn.toFixed(6), '-t', spec.duration.toFixed(6), '-i', spec.source,
    '-f', 'rawvideo', '-pix_fmt', 'gray', '-s', `${spec.matteWidth}x${spec.matteHeight}`, '-r', String(fps), '-i', 'pipe:0',
    '-filter_complex',
    `[0:v]fps=${fps},format=yuv420p[src];[1:v][src]scale2ref=flags=bicubic[m][s];[s][m]alphamerge,format=yuva420p[v]`,
    '-map', '[v]',
  ];
  if (spec.withAudio) args.push('-map', '0:a:0?', '-c:a', 'libopus', '-b:a', '160k');
  args.push(
    '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-b:v', '0', '-crf', '28', '-row-mt', '1',
    '-deadline', 'good', '-cpu-used', '4', '-auto-alt-ref', '0',
    '-t', spec.duration.toFixed(6), spec.outPath,
  );
  return startJob(args, spec.outPath, 'libvpx-vp9', [], 'matte', cleanLoad(spec.load)?.priority);
}

function startJob(args: string[], outPath: string, encoder: string, temps: string[] = [], kind: 'export' | 'matte' = 'export', priority?: LoadPriority): string {
  const spec = { outPath } as ExportSpec;
  // Taken before ffmpeg can open the file (removeOutput).
  const before = fileState(outPath);
  const proc = spawn(ffmpegPath(), args, { windowsHide: true });
  applyPriority(proc, priority);
  // Files made for this export go when its ffmpeg is done with them (finished, cancelled or failed).
  if (temps.length) proc.on('close', () => removeFiles(temps));
  const job: Job = {
    proc,
    spec,
    encoder,
    kind,
    stderr: '',
    failed: false,
    before,
    exited: new Promise((resolve) => {
      proc.on('close', (code) => resolve(code));
      proc.on('error', (e) => {
        job.failed = true;
        job.stderr += `\n${e.message}`;
        resolve(-1);
      });
    }),
  };
  proc.stderr?.on('data', (c: Buffer) => {
    job.stderr += c.toString();
    if (job.stderr.length > 64_000) job.stderr = job.stderr.slice(-32_000);
  });
  proc.stdin?.on('error', () => {
    job.failed = true;
  });
  const id = newId('job');
  jobs.set(id, job);
  exportJobsChanged();
  return id;
}

/**
 * x265 writes its own report to stderr whatever ffmpeg's log level: its settings when it starts and
 * its statistics when it closes, which comes after ffmpeg's errors. None of it says why an export
 * failed, and it would push those errors out of the lines kept (engine/exporter.ts reads them).
 */
const X265_REPORT = /^(x265 \[(info|warning)\]:|encoded \d+ frames in )/;

/** The last lines of what an encoder job's ffmpeg said, without x265's report. */
function encoderLog(job: Job): string {
  return tailLog(job.stderr.split(/\r?\n/).filter((l) => !X265_REPORT.test(l.trim())).join('\n'));
}

export async function exportFrame(id: string, rgba: Uint8Array): Promise<void> {
  const job = jobs.get(id);
  if (!job) throw new Error('Unknown export job');
  if (job.failed || job.proc.exitCode !== null) {
    // An ffmpeg that has ended may not have been heard out yet: its last words say why (a file that
    // cannot be written), so they are waited for, for a second at most.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([job.exited, new Promise<void>((resolve) => (timer = setTimeout(resolve, 1000)))]);
    clearTimeout(timer);
    throw new Error(encoderLog(job) || 'Encoder stopped');
  }
  const stdin = job.proc.stdin!;
  const ok = stdin.write(Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength));
  if (!ok) {
    await new Promise<void>((resolve) => {
      const done = () => {
        stdin.off('drain', done);
        job.proc.off('close', done);
        resolve();
      };
      stdin.on('drain', done);
      job.proc.on('close', done);
    });
  }
}

export async function exportFinish(id: string): Promise<ExportResult> {
  const job = jobs.get(id);
  if (!job) return { ok: false, error: 'Unknown export job' };
  job.proc.stdin?.end();
  const code = await job.exited;
  jobs.delete(id);
  // The finished file is named before the count: the message of the count stays the last one of an export.
  if (code === 0 && !job.failed && job.kind === 'export') exportDone(job.spec.outPath);
  exportJobsChanged();
  if (code === 0 && !job.failed) return { ok: true, encoder: job.encoder, ...(job.soundCuts ? { soundCuts: job.soundCuts } : {}) };
  // ffmpeg failed at the end, where a sound-only export learns of any failure (and an MP4 of a disk
  // that fills up with its last packets or its index): what it began to write goes, as after a
  // failure while frames are sent (exportCancel).
  if (code !== 0) removeOutput(job);
  return { ok: false, error: encoderLog(job) || `ffmpeg exited with code ${code}` };
}

/**
 * Removes what the job's ffmpeg wrote at the output's path, once it has ended without finishing the
 * file. A file that was there before the export and that its ffmpeg never opened is not the
 * export's: ffmpeg stopped before it got that far (the file is read-only or open in another
 * program, a sound file is missing, the file is one of the export's own sound files). It stays, as
 * it was.
 */
function removeOutput(job: Job): void {
  const now = fileState(job.spec.outPath);
  if (job.before && now && now.size === job.before.size && now.mtimeMs === job.before.mtimeMs) return;
  try {
    fs.unlinkSync(job.spec.outPath);
  } catch {
    // partial file may not exist
  }
}

/**
 * Stops the export job `id` and removes its file. `id` may also be the cancel key of an export
 * still laying out its sound (ExportSpec.cancelKey): that stops, and its exportStart rejects with
 * 'cancelled'.
 */
export async function exportCancel(id: string): Promise<void> {
  const job = jobs.get(id);
  if (!job) {
    layouts.get(id)?.abort();
    return;
  }
  jobs.delete(id);
  exportJobsChanged();
  job.proc.stdin?.destroy();
  job.proc.kill();
  await job.exited;
  removeOutput(job);
}

export function killAll(): void {
  // Sound still being laid out stops first, so that it starts no encoder.
  for (const a of layouts.values()) a.abort();
  for (const id of [...decoders.keys()]) decoderClose(id);
  for (const job of jobs.values()) job.proc.kill();
  jobs.clear();
  exportJobsChanged();
  // The process may be ending, with no time left to hear its ffmpegs close. A file an
  // ffmpeg still holds stays listed: its 'close' handler or the next sweep removes it.
  removeFiles([...liveTemps]);
}

let exportJobsListener: ((count: number) => void) | null = null;
let lastExportJobs = 0;
/**
 * Calls `cb` with the number of export jobs running here each time it changes (main/perf.ts: hold background
 * jobs, keep the computer awake). A media worker also posts it to the main process as { type: 'exportJobs', count }.
 */
export function onExportJobs(cb: ((count: number) => void) | null): void {
  exportJobsListener = cb;
}
/** Reports the number of export jobs (matte jobs do not count) when it changed. */
function exportJobsChanged(): void {
  let n = 0;
  for (const j of jobs.values()) if (j.kind === 'export') n++;
  if (n === lastExportJobs) return;
  lastExportJobs = n;
  exportJobsListener?.(n);
  const port = (process as unknown as { parentPort?: { postMessage?: (m: unknown) => void } }).parentPort;
  if (typeof port?.postMessage === 'function') port.postMessage({ type: 'exportJobs', count: n });
}

let exportDoneListener: ((outPath: string) => void) | null = null;
/**
 * Calls `cb` with the path of each export that ended well here (main/index.ts: the only files "Play" opens).
 * A media worker also posts it to the main process as { type: 'exportDone', path }.
 */
export function onExportDone(cb: ((outPath: string) => void) | null): void {
  exportDoneListener = cb;
}
function exportDone(outPath: string): void {
  exportDoneListener?.(outPath);
  const port = (process as unknown as { parentPort?: { postMessage?: (m: unknown) => void } }).parentPort;
  if (typeof port?.postMessage === 'function') port.postMessage({ type: 'exportDone', path: outPath });
}
