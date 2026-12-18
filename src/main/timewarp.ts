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
import { ffmpegPath, ffprobePath, run } from './ffmpeg';
import { localInput } from './paths';
import { applyPriority } from './load';
import type { LoadPriority, WarpSegment } from '../shared/api';

/**
 * The message of a decode of a clip's sound that failed without a word from ffmpeg; the page
 * shows it in words (export.soundUnreadable).
 */
export const SOUND_UNREADABLE = 'KADRO_SOUND_UNREADABLE';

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
 */
export async function renderWarped(job: WarpJob, outFile: string, signal?: AbortSignal, priority?: LoadPriority): Promise<boolean> {
  localInput(job.path);
  const segs = usableWarp(job.warp);
  // Not reached from an export, which lays out only clips with a usable curve.
  if (segs.length === 0) throw new Error(SOUND_UNREADABLE);
  if (signal?.aborted) throw new Error('cancelled');
  const rate = WARP_RATE;
  const total = Math.max(1, Math.round(job.duration * rate));
  const sourceAt = (t: number) => job.sourceIn + warpSource(segs, job.from + t);
  // A little before and after, so the first and last grains have something to lean on.
  const margin = (GRAIN + SEEK + 64) / rate;
  const first = Math.max(0, sourceAt(0) - margin);
  const length = Math.max(0.05, sourceAt(job.duration) - first + margin + 0.05);
  // The decode below is taken to start at source second `first`. Sound that begins later in the
  // file gets silence from the seek point up to it (aresample's first_pts), instead of moving up.
  const late = (await soundLead(job.path)) - first > LATE_SOUND;
  if (signal?.aborted) throw new Error('cancelled');
  // The first sound track, as the mix ([N:a]) and the proxies take: left to itself
  // ffmpeg picks the default track or the one with the most channels.
  const proc = spawn(
    ffmpegPath(),
    [
      '-hide_banner', '-loglevel', 'error', ...soundSeek(job.path, first), '-t', length.toFixed(6), '-i', job.path, '-map', '0:a:0', '-vn', '-sn', '-dn',
      ...(late ? ['-af', `aresample=${rate}:async=1:first_pts=0`] : []),
      '-ac', '2', '-ar', String(rate), '-f', 'f32le', 'pipe:1',
    ],
    { windowsHide: true },
  );
  applyPriority(proc, priority);
  let stderr = '';
  proc.stderr?.on('data', (c: Buffer) => {
    stderr = (stderr + c.toString()).slice(-4000);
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
      return false;
    }

    const out = fs.createWriteStream(outFile);
    const finished = new Promise<void>((resolve, reject) => {
      out.on('finish', resolve);
      out.on('error', reject);
    });
    // Awaited only after the loop: until then a write error must not count as an unhandled rejection.
    finished.catch(() => undefined);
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
    return true;
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}
