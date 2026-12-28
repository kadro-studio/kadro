// Media analysis: probing, thumbnails, filmstrips, waveforms and playback proxies.
// Results are cached on disk keyed by file path + size + modification time.
import { app } from 'electron';
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { ffmpegPath, ffprobePath, hwEncoders, run as runBase, tailLog, type RunOptions } from './ffmpeg';
import { removeFfmpegCopy, writeFfmpegCopy } from './ffmpegCopy';
import { applyPriority, cleanLoad, decoderThreadArgs, encoderThreadArgs } from './load';
import { withJobSlot } from './jobSlots';
import type { LoadPriority, LoadSpec } from '../shared/api';
// Every path from the renderer goes through localInput first: ffmpeg opens addresses as well as files.
import { localInput } from './paths';
import { renameRetrying, whileHeld } from './fsretry';
import { CLOCK_CONTAINER, LATE_SOUND, pictureSeek, soundLead, soundSeek } from './timewarp';
import { filterLines, parseLoudnorm } from './loudness';
import { smoothCopySpan, usableLength } from '../shared/smoothCopy';
import { needsIndexedCopy, WEBM_CODECS } from '../shared/liveMedia';
import {
  SEEK_BY_CLOCK,
  WAVEFORM_RATE,
  type DenoiseOptions,
  type FilmstripInfo,
  type Loudness,
  type MediaKind,
  type MediaProbe,
  type StabilizeOptions,
} from '../shared/api';

/** ffmpeg's `run` with the process lowered to `priority` (Settings → Performance); options as given without one. */
const runWith = (priority?: LoadPriority) => (bin: string, args: string[], opts: RunOptions = {}) =>
  runBase(bin, args, priority ? { ...opts, priority } : opts);
const run = runWith();

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tif', '.tiff', '.avif']);

let cacheRoot: string | null = null;
function cacheDir(): string {
  if (!cacheRoot) {
    cacheRoot = path.join(app.getPath('userData'), 'media-cache');
    fs.mkdirSync(cacheRoot, { recursive: true });
  }
  return cacheRoot;
}

async function cacheKey(file: string): Promise<string> {
  const st = await fs.promises.stat(file);
  return crypto.createHash('sha1').update(`${file}|${st.size}|${st.mtimeMs}`).digest('hex').slice(0, 20);
}

async function cachePath(file: string, suffix: string): Promise<string> {
  return path.join(cacheDir(), `${await cacheKey(file)}${suffix}`);
}

function exists(p: string): boolean {
  try {
    return fs.statSync(p).size > 0;
  } catch {
    return false;
  }
}

function parseRate(r: string | undefined): number {
  if (!r) return 0;
  const [a, b] = r.split('/').map(Number);
  if (!b) return a || 0;
  return a / b;
}

interface FfStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  duration?: string;
  start_time?: string;
  tags?: Record<string, string>;
  color_space?: string;
  pix_fmt?: string;
  disposition?: Record<string, number>;
  side_data_list?: { rotation?: number }[];
}

/**
 * The second of the clock of a file of SEEK_BY_CLOCK at which the preview's copy of it begins (MediaProbe.startTime): the
 * start of its first picture or first sound track, whichever comes first, as ffmpeg counts a transport or program stream
 * from the tracks it reads. Not the file's own start, which may be that of a track nobody hears or sees (a second
 * language, another program). An .flv is counted from the file's start.
 */
function clockStart(format: { format_name?: string; start_time?: string } | undefined, v?: FfStream, a?: FfStream): number {
  const own = [v, a].map((s) => parseFloat(s?.start_time ?? '')).filter(Number.isFinite);
  return format?.format_name === 'flv' || !own.length ? parseFloat(format?.start_time ?? '') : Math.min(...own);
}

export async function probe(file: string): Promise<MediaProbe> {
  localInput(file);
  const st = await fs.promises.stat(file);
  const r = await run(ffprobePath(), ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]);
  if (r.code !== 0) throw new Error(tailLog(r.stderr) || 'ffprobe failed');
  const info = JSON.parse(r.stdout.toString()) as {
    streams?: FfStream[];
    format?: { duration?: string; format_name?: string; start_time?: string };
  };
  const streams = info.streams ?? [];
  const ext = path.extname(file).toLowerCase();
  const v = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const a = streams.find((s) => s.codec_type === 'audio');

  let width = v?.width ?? 0;
  let height = v?.height ?? 0;
  const rotation = Number(v?.side_data_list?.find((d) => d.rotation != null)?.rotation ?? v?.tags?.rotate ?? 0);
  if (Math.abs(rotation) % 180 === 90) [width, height] = [height, width];

  const isImage = IMAGE_EXT.has(ext) && !!v;
  const kind: MediaKind = isImage ? 'image' : v ? 'video' : 'audio';
  if (!v && !a) throw new Error('No audio or video streams');

  let duration = Number(info.format?.duration ?? v?.duration ?? a?.duration ?? 0);
  if (!Number.isFinite(duration)) duration = 0;
  if (kind === 'image') duration = 0;
  // ffprobe gives a GIF no duration: an animated one lasts as long as its frames do (a single frame stays a still).
  if (kind === 'video' && !(duration > 0) && v?.codec_name === 'gif') duration = await gifLength(file, info.format?.format_name === 'gif');

  let fps = parseRate(v?.avg_frame_rate) || parseRate(v?.r_frame_rate);
  if (!Number.isFinite(fps) || fps <= 0 || fps > 240) fps = 30;
  // Told only for the files whose picture is found by it (pictureSeek).
  const startTime = SEEK_BY_CLOCK.test(file) && CLOCK_CONTAINER.test(info.format?.format_name ?? '') ? clockStart(info.format, v, a) : NaN;

  return {
    path: file,
    name: path.basename(file),
    kind,
    duration,
    width,
    height,
    fps,
    hasVideo: !!v,
    hasAudio: !!a && kind !== 'image',
    videoCodec: v?.codec_name ?? null,
    audioCodec: a?.codec_name ?? null,
    container: info.format?.format_name ?? '',
    size: st.size,
    colorSpace: v?.color_space && v.color_space !== 'unknown' ? v.color_space : null,
    hasAlpha: kind === 'video' && (v?.tags?.alpha_mode === '1' || v?.tags?.ALPHA_MODE === '1' || /^(yuva|rgba|argb|bgra|abgr)/.test(v?.pix_fmt ?? '')),
    ...(Number.isFinite(startTime) ? { startTime } : {}),
  };
}

/**
 * Seconds an animated GIF plays (its frames' delays together, as ffmpeg reads them), or 0 for a GIF
 * of one frame and when its frames cannot be read. The GIF demuxer of this ffprobe (4.0) turns a delay
 * under 2 hundredths into 10; the app's ffmpeg (6.1), which makes the proxy and decodes the GIF for the
 * export, the still and the reverse, keeps 1 hundredth and turns only 0 into 10. '-min_delay 1' makes
 * ffprobe count as that ffmpeg plays (`gifDemuxer`: the file is a GIF, the only demuxer with the option).
 */
async function gifLength(file: string, gifDemuxer: boolean): Promise<number> {
  const r = await run(ffprobePath(), [
    '-v', 'error', ...(gifDemuxer ? ['-min_delay', '1'] : []),
    '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,duration_time', '-of', 'json', file,
  ]);
  if (r.code !== 0) return 0;
  try {
    const packets = (JSON.parse(r.stdout.toString()) as { packets?: { pts_time?: string; duration_time?: string }[] }).packets ?? [];
    if (packets.length < 2) return 0;
    let end = 0;
    for (const p of packets) {
      const at = Number(p.pts_time);
      const length = Number(p.duration_time);
      if (Number.isFinite(at)) end = Math.max(end, at + (Number.isFinite(length) && length > 0 ? length : 0));
    }
    return end;
  } catch {
    return 0;
  }
}

export async function thumbnail(file: string, kind: MediaKind, duration: number): Promise<string | null> {
  localInput(file);
  if (kind === 'audio') return null;
  const out = await cachePath(file, '.thumb.jpg');
  if (exists(out)) return out;
  const args = ['-hide_banner', '-loglevel', 'error', '-y'];
  if (kind === 'video') args.push('-ss', Math.min(1, duration * 0.1).toFixed(3));
  args.push('-i', file, '-frames:v', '1', '-vf', "scale='min(320,iw)':-2", '-q:v', '4', out);
  const r = await run(ffmpegPath(), args);
  if (r.code !== 0 || !exists(out)) return null;
  return out;
}

const STRIP_TILE_H = 72;
const STRIP_MAX_TILES = 120;

export async function filmstrip(file: string, width: number, height: number, duration: number): Promise<FilmstripInfo | null> {
  localInput(file);
  if (!(duration > 0) || !width || !height) return null;
  const tileH = STRIP_TILE_H;
  const tileW = Math.max(32, Math.min(256, Math.round((tileH * width) / height / 2) * 2));
  const count = Math.max(1, Math.min(STRIP_MAX_TILES, Math.ceil(duration)));
  const interval = duration / count;
  const out = await cachePath(file, `.strip${count}.jpg`);
  const info: FilmstripInfo = { path: out, count, tileW, tileH, interval };
  if (exists(out)) return info;
  // Decoding only keyframes keeps this fast even for long files.
  const vf = `fps=${(count / duration).toFixed(6)},scale=${tileW}:${tileH},tile=${count}x1`;
  const r = await run(ffmpegPath(), [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-skip_frame', 'nokey', '-i', file,
    '-an', '-vf', vf, '-frames:v', '1', '-q:v', '5', out,
  ]);
  if (r.code !== 0 || !exists(out)) {
    // Some codecs reject skip_frame; retry with a full decode.
    const r2 = await run(ffmpegPath(), [
      '-hide_banner', '-loglevel', 'error', '-y', '-i', file,
      '-an', '-vf', vf, '-frames:v', '1', '-q:v', '5', out,
    ]);
    if (r2.code !== 0 || !exists(out)) return null;
  }
  return info;
}

const WAVE_SAMPLE_RATE = 4000;

/** Peak amplitude envelope, WAVEFORM_RATE values per second, 0..255. */
export async function waveform(file: string): Promise<Uint8Array | null> {
  localInput(file);
  const out = await cachePath(file, '.peaks');
  if (exists(out)) return new Uint8Array(await fs.promises.readFile(out));

  const samplesPerPeak = WAVE_SAMPLE_RATE / WAVEFORM_RATE;
  const peaks: number[] = [];
  let leftover: Buffer | null = null;
  let count = 0;
  let max = 0;

  const r = await run(
    ffmpegPath(),
    ['-hide_banner', '-loglevel', 'error', '-i', file, '-vn', '-ac', '1', '-ar', String(WAVE_SAMPLE_RATE), '-f', 's16le', '-acodec', 'pcm_s16le', 'pipe:1'],
    {
      onStdout: (chunk) => {
        let buf = leftover ? Buffer.concat([leftover, chunk]) : chunk;
        const usable = buf.length - (buf.length % 2);
        leftover = usable < buf.length ? buf.subarray(usable) : null;
        buf = buf.subarray(0, usable);
        for (let i = 0; i < buf.length; i += 2) {
          const v = Math.abs(buf.readInt16LE(i));
          if (v > max) max = v;
          if (++count === samplesPerPeak) {
            peaks.push(max);
            count = 0;
            max = 0;
          }
        }
      },
    },
  );
  if (count > 0) peaks.push(max);
  if (r.code !== 0 && peaks.length === 0) return null;

  // Perceptual scaling so quiet passages remain visible.
  const data = new Uint8Array(peaks.length);
  for (let i = 0; i < peaks.length; i++) {
    data[i] = Math.round(Math.sqrt(peaks[i] / 32768) * 255);
  }
  await fs.promises.writeFile(out, data);
  return data;
}

/**
 * Mono 16 kHz float PCM of a source range, for speech recognition and the beat search. It is read as
 * the export reads a clip's sound (soundSeek): a WebM from its very start without '-ss', so its
 * beats land where they are heard, and sound that starts later in the file than the range (soundLead)
 * after silence up to where it starts, so its beats and words keep their times. Every other read is
 * exactly as before.
 */
export async function readPcm(file: string, start: number, duration: number): Promise<Float32Array> {
  localInput(file);
  const from = Math.max(0, start);
  const late = (await soundLead(file)) - from > LATE_SOUND;
  const r = await run(ffmpegPath(), [
    '-hide_banner', '-loglevel', 'error',
    ...soundSeek(file, from), '-t', Math.max(0.01, duration).toFixed(6), '-i', file,
    ...(late ? ['-af', 'aresample=async=1:first_pts=0'] : []),
    '-vn', '-ac', '1', '-ar', '16000', '-f', 'f32le', 'pipe:1',
  ]);
  if (r.code !== 0) throw new Error(tailLog(r.stderr) || 'Audio extraction failed');
  const buf = r.stdout;
  return new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength - (buf.byteLength % 4)));
}

// AI model files downloaded by the renderer, cached on disk by URL.
function modelFile(url: string): string {
  const dir = path.join(app.getPath('userData'), 'models');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, crypto.createHash('sha1').update(url).digest('hex'));
}

export async function modelCacheGet(url: string): Promise<Uint8Array | null> {
  try {
    return new Uint8Array(await fs.promises.readFile(modelFile(url)));
  } catch {
    return null;
  }
}

export async function modelCachePut(url: string, data: Uint8Array): Promise<void> {
  const file = modelFile(url);
  await fs.promises.writeFile(`${file}.part`, data);
  await renameRetrying(`${file}.part`, file);
}

/** Unique path for generated files (AI results and similar). */
export async function workPath(name: string): Promise<string> {
  const dir = path.join(cacheDir(), 'work');
  await fs.promises.mkdir(dir, { recursive: true });
  const safe = name.replace(/[^\w.-]+/g, '_').slice(-80);
  return path.join(dir, `${Date.now().toString(36)}-${safe}`);
}

/**
 * The key of a file's indexed copy: one copy per file and version of its bytes (size, time), whatever the
 * spelling of its path (on Windows letter case and slashes do not make another file).
 */
function indexKey(file: string, st: fs.Stats): string {
  const abs = path.resolve(file);
  const id = process.platform === 'win32' ? abs.toLowerCase() : abs;
  return crypto.createHash('sha1').update(`indexed|${id}|${st.size}|${st.mtimeMs}`).digest('hex').slice(0, 20);
}

/** Room an indexed copy must leave on its disk beyond its own size (about the file's): no copy fills the disk. */
const INDEX_SPARE_BYTES = 256 * 1024 * 1024;

/** Bytes free for this user on the disk of `dir`; Infinity when the system does not say (the copy is then tried). */
async function freeBytes(dir: string): Promise<number> {
  try {
    const s = await fs.promises.statfs(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return Infinity;
  }
}

/** Indexed copies being written, by their key: a second request for the same file (any spelling) waits for the first. */
const indexJobs = new Map<string, Promise<string>>();
/** What stops each indexed copy being written (stopIndexedCopies). */
const indexStops = new Set<AbortController>();

/**
 * The file to edit instead of `file`, given its probe. A Matroska/WebM file written live (needsIndexedCopy: no
 * duration, no index) gets a copy with the same packets plus its duration and an index (Cues): ffmpeg -c copy,
 * made once per file and version of its bytes, kept in work/ as a processed copy (storage.ts), written first to
 * `<key>.indexed.part.<ext>` in the cache root (a temp file the start-up sweep and Clear cache remove) and renamed
 * when ffmpeg is done. The copy is a .webm when the file is one and holds only WebM codecs (the export then reads
 * its sound as it read the file's: timewarp.ts soundSeek), else a .mkv. Any other file comes back as it is, and so
 * does a file whose copy is not made: ffmpeg missing or failing, the file gone, not enough free space for the
 * copy and 256 MB more, the app quitting (stopIndexedCopies). The preview plays the original then. The original
 * is never changed, moved or deleted. Throws only for a path that is not a local file (localInput).
 */
export async function indexedMedia(file: string, info: MediaProbe): Promise<string> {
  localInput(file);
  if (!needsIndexedCopy(info)) return file;
  let st: fs.Stats;
  try {
    st = await fs.promises.stat(file);
  } catch {
    return file; // gone since its probe: the caller keeps what it has
  }
  const key = indexKey(file, st);
  const ext = path.extname(file).toLowerCase() === '.webm' && [info.videoCodec, info.audioCodec].every((c) => !c || WEBM_CODECS.has(c)) ? '.webm' : '.mkv';
  const base = path.basename(file, path.extname(file)).replace(/[^\w.-]+/g, '_').slice(-60);
  const out = path.join(cacheDir(), 'work', `${key}-${base}-indexed${ext}`);
  const tmp = path.join(cacheDir(), `${key}.indexed.part${ext}`);
  if (exists(out)) return out;
  let job = indexJobs.get(key);
  if (!job) {
    const stop = new AbortController();
    indexStops.add(stop);
    job = (async () => {
      try {
        if ((await freeBytes(cacheDir())) < st.size + INDEX_SPARE_BYTES) throw new Error('not enough free disk space');
        await fs.promises.mkdir(path.dirname(out), { recursive: true });
        const r = await run(ffmpegPath(), ['-hide_banner', '-loglevel', 'error', '-y', '-i', file, '-map', '0', '-c', 'copy', tmp], { signal: stop.signal });
        return await finishOutput(tmp, out, r, 'Indexed copy');
      } catch (e) {
        await fs.promises.unlink(tmp).catch(() => undefined);
        console.warn(`No indexed copy of ${file}: ${e instanceof Error ? e.message : String(e)}`);
        return file;
      } finally {
        indexStops.delete(stop);
        indexJobs.delete(key);
      }
    })();
    indexJobs.set(key, job);
  }
  return job;
}

/** Stops the indexed copies being written (the app quits): their ffmpeg is killed and each request gets its original. */
export function stopIndexedCopies(): void {
  for (const stop of indexStops) stop.abort();
}

/**
 * The matrix the app reads a video's YUV with, the rule of yuvMatrix in engine/exporter.ts: the
 * file's tag when it has one, otherwise BT.709 from 720 lines up and BT.601 below.
 */
export function appMatrix(info: Pick<MediaProbe, 'colorSpace' | 'height'>): 'bt709' | 'bt601' | 'bt2020' {
  const cs = info.colorSpace ?? '';
  if (cs === 'bt709') return 'bt709';
  if (cs.startsWith('bt2020')) return 'bt2020';
  if (cs === 'bt470bg' || cs === 'smpte170m' || cs === 'fcc') return 'bt601';
  return info.height >= 720 ? 'bt709' : 'bt601';
}

/** The decoder that keeps a VP8/VP9 picture's alpha (ffmpeg's own ones drop it), as the export's decoder picks it. */
function alphaDecoder(info: Pick<MediaProbe, 'hasAlpha' | 'videoCodec'> | null): string[] {
  if (!info?.hasAlpha) return [];
  if (info.videoCodec === 'vp9') return ['-c:v', 'libvpx-vp9'];
  if (info.videoCodec === 'vp8') return ['-c:v', 'libvpx'];
  return [];
}

/** How many frames seesThrough looks at, and how wide (wider pictures are shrunk by averaging). */
const SEE_FRAMES = 300;
const SEE_WIDTH = 160;
/** seesThrough's answers, by version of a file. */
const seen = new Map<string, Promise<boolean>>();

/**
 * Whether a picture lets what is under it show through: some pixel of its first SEE_FRAMES frames is not
 * fully opaque. probe() marks every GIF as transparent (its decoder always gives BGRA), yet most GIFs are
 * opaque, and one whose later frames are clear only where the frame before stays shows no clear pixel
 * either; the tools that bake an opaque copy ask about a GIF only when this says yes. A shrunk square
 * with a clear pixel in it stays under 255, and ffmpeg stops at the first one found. No for a file
 * without alpha and one that cannot be read. Each version of a file is looked at once.
 */
export async function seesThrough(file: string): Promise<boolean> {
  localInput(file);
  let key: string;
  try {
    key = await cacheKey(file);
  } catch {
    return false;
  }
  let answer = seen.get(key);
  if (!answer) {
    answer = (async () => {
      const info = await probe(file).catch(() => null);
      if (!info?.hasAlpha) return false;
      let clear = false;
      const stop = new AbortController();
      await run(
        ffmpegPath(),
        [
          '-hide_banner', '-loglevel', 'error', ...alphaDecoder(info), '-i', file,
          '-map', '0:v:0', '-frames:v', String(SEE_FRAMES),
          '-vf', `format=rgba,alphaextract,scale='min(${SEE_WIDTH},iw)':-1:flags=area`,
          '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1',
        ],
        {
          onStdout: (chunk) => {
            if (!clear && chunk.some((a) => a < 255)) {
              clear = true;
              stop.abort();
            }
          },
          signal: stop.signal,
        },
      ).catch(() => null);
      return clear;
    })();
    seen.set(key, answer);
  }
  return answer;
}

/**
 * Full-resolution still of one source frame (freeze frames), with the colours and the transparency
 * the clip shows: the picture's YUV is turned into RGB with the app's matrix (appMatrix) from the
 * file's own range, a transparent picture keeps its alpha (VP8/VP9 read with libvpx), and the PNG
 * carries no colour tags, so it shows its pixels as they are. Stills made before ('.frame<ms>.png':
 * ffmpeg's own matrix, tags, no VP9 alpha) are not used again; the projects that hold one keep it.
 * The still is the first frame from `time` on; when none starts there (`time` falls inside the last
 * frame of a GIF or a slow video, or just past the end), it is the last frame before `time`.
 * In transport and program streams (and the head of an .flv) it is found by the file's time stamps, as
 * the export finds it (pictureSeek); their stills have a name of their own ('…s.png'), as those made
 * before show the next key frame's picture.
 */
export async function extractFrame(file: string, time: number): Promise<string> {
  localInput(file);
  const looked = SEEK_BY_CLOCK.test(file) ? await probe(file).catch(() => null) : undefined;
  const byClock = looked?.startTime === undefined ? null : pictureSeek(file, Math.max(0, time), { start: looked.startTime, frame: 1 / looked.fps });
  const out = await cachePath(file, `.frame${Math.round(time * 1000)}${byClock ? 's' : 'c'}.png`);
  if (exists(out)) return out;
  // A file ffprobe cannot read gets ffmpeg's own conversion, as before.
  const info = looked === undefined ? await probe(file).catch(() => null) : looked;
  const convert = info
    ? [
        `scale=in_color_matrix=${appMatrix(info)}:out_range=pc:flags=accurate_rnd+full_chroma_int`,
        `format=${info.hasAlpha ? 'rgba' : 'rgb24'}`,
        'setparams=color_primaries=unknown:color_trc=unknown:colorspace=unknown:range=unknown',
      ]
    : [];
  const tmp = `${out}.part.png`;
  const head = ['-hide_banner', '-loglevel', 'error', '-y', ...alphaDecoder(info)];
  if (byClock) {
    const still = (seek: string[], pick: string, ...out: string[]) =>
      run(ffmpegPath(), [...head, ...seek, '-i', file, '-map', '0:v:0', '-vf', [pick, 'setpts=PTS-STARTPTS', ...convert].join(','), ...out, tmp]);
    let r = await still(byClock.seek, byClock.trim, '-frames:v', '1');
    // No frame from `time` on: the last one before it. Each frame looked at is written as a full-size PNG, so the last
    // 2 s are tried first, and all that the jump reads (12 s: minutes in 4K) only when they hold none.
    const near = r.code === 0 && !exists(tmp) ? pictureSeek(file, Math.max(0, time - 2), { start: looked!.startTime!, frame: 1 / looked!.fps }) : null;
    if (near) r = await still(near.seek, near.trim, '-update', '1');
    if (r.code === 0 && !exists(tmp)) r = await still(byClock.seek, 'null', '-update', '1');
    return finishOutput(tmp, out, r, 'Frame extraction');
  }
  let r = await run(ffmpegPath(), [...head, '-ss', time.toFixed(6), '-i', file, '-frames:v', '1', ...(convert.length ? ['-vf', convert.join(',')] : []), tmp]);
  if (r.code === 0 && !exists(tmp)) {
    // ffmpeg found no frame from `time` on (and says nothing): the frames of the last 2 s before it are
    // read, and the last one is kept (-update writes each over the one before).
    const back = Math.max(0, time - 2);
    const upTo = `select='lte(t,${(time - back).toFixed(6)})'`;
    r = await run(ffmpegPath(), [...head, '-ss', back.toFixed(6), '-i', file, '-vf', [upTo, ...convert].join(','), '-update', '1', tmp]);
  }
  return finishOutput(tmp, out, r, 'Frame extraction');
}

const REVERSE_CHUNK = 2;
/** A last chunk shorter than this joins the one before it: a sliver at the end of a file may hold no frame at all. */
const MIN_CHUNK = 0.25;

/**
 * The filter that holds a picture's last frame for `hold` more seconds (a smooth copy's missing tail):
 * whole frames at the file's rate, never fewer than asked, so the copy is not shorter than the range.
 */
function holdLastFrame(hold: number, fps: number): string {
  return fps > 0 ? `tpad=stop_mode=clone:stop=${Math.max(1, Math.ceil(hold * fps - 1e-6))}` : `tpad=stop_mode=clone:stop_duration=${hold.toFixed(6)}`;
}

/** Kinds of the streams in a file ('video', 'audio'); none when ffprobe cannot read it. */
async function streamKinds(file: string): Promise<string[]> {
  const r = await run(ffprobePath(), ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', file]);
  return r.code === 0 ? r.stdout.toString().split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
}

/**
 * Reversed copy of a source range. ffmpeg's reverse filter buffers every frame,
 * so the range is reversed in short chunks that are then joined back to front.
 * The range ends at the end of the file (a clip may run past it, as a GIF placed
 * before its length was known did); the copy then covers what the file has, and a
 * range that starts at or past the end gets the file's last quarter second. A smooth
 * slow-motion copy stands for more than it has (shared/smoothCopy.ts): a range that
 * runs on past its last frame gets that frame held up to the range's end (at most
 * k × the copy's range), as the clip that plays it shows it. The reversed copy is
 * then as long as asked, and its first frame is the moment the clip's linked sound,
 * reversed from its own file, starts with.
 */
export async function reverseRange(
  file: string,
  start: number,
  duration: number,
  withAudio: boolean,
  onProgress: (p: number) => void,
  load?: LoadSpec,
): Promise<string> {
  localInput(file);
  const run = runWith(cleanLoad(load)?.priority);
  const info = await probe(file).catch(() => null);
  let from = start;
  let span = duration;
  const length = info?.duration ?? 0;
  // Seconds the file's last frame is held after its end (a smooth copy only).
  let hold = 0;
  if (length > 0 && from + span > length) {
    const to = Math.min(from + span, usableLength(file, length));
    if (to > length && from <= length - MIN_CHUNK) {
      hold = to - length;
      span = length - from;
    } else {
      from = Math.max(0, Math.min(from, length - MIN_CHUNK));
      span = length - from;
    }
  }
  // With sound ('a') or without ('n'): Reverse must not get the silent copy a boomerang made of the same
  // range. Copies named before the letter (either kind) are never returned again. A held end counts in the
  // length (a copy made before it was held is named by the file's end, and is not returned again).
  const out = await cachePath(file, `.rev${Math.round(from * 1000)}_${Math.round((span + hold) * 1000)}${withAudio ? 'a' : 'n'}.mp4`);
  if (exists(out)) return out;
  // Not in a job slot: a short job, asked for from the timeline, no task id to cancel it by.
  const gpu = (await hwEncoders()).includes('nvenc');
  const video = gpu
    ? ['-c:v', 'h264_nvenc', '-preset', 'p5', '-rc', 'vbr', '-cq', '18', '-b:v', '0']
    : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16'];
  let count = Math.max(1, Math.ceil(span / REVERSE_CHUNK - 1e-6));
  if (count > 1 && span - (count - 1) * REVERSE_CHUNK < MIN_CHUNK) count--;
  // What every chunk must hold: the picture, or the sound of a file without one. (A chunk with the
  // picture past the end of a shorter sound is joined as before.)
  const need = info && !info.hasVideo ? 'audio' : 'video';
  const parts: string[] = [];
  const made: string[] = [];
  try {
    for (let i = 0; i < count; i++) {
      const s = from + i * REVERSE_CHUNK;
      const d = i === count - 1 ? from + span - s : REVERSE_CHUNK;
      const part = `${out}.part${i}.mp4`;
      // The last chunk ends at the file's end: the held frame goes after it, so it plays first once reversed.
      const pad = i === count - 1 && hold > 0;
      const args = ['-hide_banner', '-loglevel', 'error', '-y', '-ss', s.toFixed(6), '-t', d.toFixed(6), '-i', file, '-vf', pad ? `${holdLastFrame(hold, info?.fps ?? 0)},reverse` : 'reverse'];
      args.push(...(withAudio ? ['-af', pad ? `apad=pad_dur=${hold.toFixed(6)},areverse` : 'areverse', '-c:a', 'aac', '-b:a', '192k'] : ['-an']));
      args.push(...video, '-pix_fmt', 'yuv420p', part);
      const r = await run(ffmpegPath(), args);
      made.push(part);
      if (r.code !== 0 || !exists(part)) throw new Error(tailLog(r.stderr) || 'Reverse failed');
      // ffmpeg writes a chunk it found nothing in as a file without streams, which the join cannot take.
      // A picture (or sound) may end before the file's length says: the copy then ends with the last
      // chunk that has it, as the chunks after it have nothing either.
      if (!(await streamKinds(part)).includes(need)) {
        if (parts.length > 0) break;
        throw new Error('Reverse failed');
      }
      parts.push(part);
      onProgress((i + 1) / (count + 1));
    }
    // Last chunk of the source plays first.
    const list = `${out}.txt`;
    await fs.promises.writeFile(list, [...parts].reverse().map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n'));
    const tmp = `${out}.part.mp4`;
    const r = await run(ffmpegPath(), ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', tmp]);
    await fs.promises.unlink(list).catch(() => undefined);
    if (r.code !== 0 || !exists(tmp)) {
      await fs.promises.unlink(tmp).catch(() => undefined);
      throw new Error(tailLog(r.stderr) || 'Reverse join failed');
    }
    await renameRetrying(tmp, out);
    onProgress(1);
    return out;
  } finally {
    // Every chunk goes, the ones left out and a failed one too.
    for (const p of made) await fs.promises.unlink(p).catch(() => undefined);
  }
}

/** Parses `-progress pipe:1` output into progress over [from, from + span]. */
function progressReader(duration: number, onProgress: (p: number) => void, from = 0, span = 1): (chunk: Buffer) => void {
  let lastReport = 0;
  return (chunk) => {
    const re = /out_time_us=(\d+)/g;
    let match: RegExpExecArray | null;
    let us = -1;
    const s = chunk.toString();
    while ((match = re.exec(s))) us = Number(match[1]);
    if (us < 0 || !(duration > 0)) return;
    const now = Date.now();
    if (now - lastReport < 200) return;
    lastReport = now;
    onProgress(from + span * Math.min(0.999, us / 1e6 / duration));
  };
}

async function videoEncoderArgs(quality: number): Promise<string[]> {
  const gpu = (await hwEncoders()).includes('nvenc');
  return gpu
    ? ['-c:v', 'h264_nvenc', '-preset', 'p5', '-rc', 'vbr', '-cq', String(quality + 1), '-b:v', '0']
    : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(quality)];
}

async function finishOutput(tmp: string, out: string, r: { code: number | null; stderr: string }, what: string): Promise<string> {
  if (r.code !== 0 || !exists(tmp)) {
    await fs.promises.unlink(tmp).catch(() => undefined);
    throw new Error(tailLog(r.stderr) || `${what} failed`);
  }
  await renameRetrying(tmp, out);
  return out;
}

/**
 * Temporary output of the tools (`${out}.part….mp4/m4a/mkv/mov/webm/png`): reverse chunks and join,
 * stabilise, slow motion, denoise, proxies (a transparent video's is a WebM) and freeze-frame stills.
 */
const PART_FILE = /\.part\d*\.(mp4|m4a|mkv|mov|webm|png)$/i;
/**
 * Only older ones go: a development copy may share the data folder, and closed reverse
 * chunks wait for their join (a file being written cannot be deleted on Windows anyway).
 */
const PART_AGE_MS = 3600 * 1000;

/**
 * Deletes the temporary files a quit, crash or power cut left in the media cache: its own
 * folder only (work/ is not entered), never a finished copy, and the folder is not created.
 */
export function sweepPartFiles(): void {
  const dir = path.join(app.getPath('userData'), 'media-cache');
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  const now = Date.now();
  for (const name of names) {
    if (!PART_FILE.test(name)) continue;
    const file = path.join(dir, name);
    try {
      const st = fs.lstatSync(file);
      if (st.isFile() && now - st.mtimeMs > PART_AGE_MS) fs.unlinkSync(file);
    } catch {
      // In use or already gone: left alone.
    }
  }
}

/**
 * Stabilised copy of a source range: vid.stab analyses camera motion in a first
 * pass and smooths it out in a second one. Aborting `signal` stops ffmpeg in
 * either pass: the call then fails and leaves no file. A smooth slow-motion copy
 * stands for more than it has (shared/smoothCopy.ts): a range that runs on past its
 * last frame gets that frame held up to the range's end (at most k × the copy's
 * range), as the clip that plays it shows it, so the stabilised copy is as long as
 * asked. Its name then ends in 'h' (a copy made before was cut at the file's end).
 */
export async function stabilize(
  file: string,
  start: number,
  duration: number,
  opts: StabilizeOptions,
  onProgress: (p: number) => void,
  signal?: AbortSignal,
  load?: LoadSpec,
): Promise<string> {
  localInput(file);
  const run = runWith(cleanLoad(load)?.priority);
  const smoothing = Math.round(4 + Math.max(0, Math.min(100, opts.smoothing)) * 0.56);
  // Only a smooth copy is looked into: any other file is read as before.
  const info = smoothCopySpan(file) !== null ? await probe(file).catch(() => null) : null;
  const length = info?.duration ?? 0;
  const hold = length > 0 && start <= length - MIN_CHUNK ? Math.max(0, Math.min(start + duration, usableLength(file, length)) - length) : 0;
  const pad = hold > 0 ? [holdLastFrame(hold, info?.fps ?? 0)] : [];
  const tag = `${Math.round(start * 1000)}_${Math.round(duration * 1000)}_${smoothing}${opts.zoom ? 'z' : ''}${hold > 0 ? 'h' : ''}`;
  const out = await cachePath(file, `.stab${tag}.mp4`);
  if (exists(out)) return out;
  // Waits for its turn (Settings → Performance); Cancel takes it out of the queue.
  return withJobSlot(async () => {
    const dir = path.dirname(out);
    // Filter options cannot hold a Windows drive path unescaped, so the
    // transforms file is addressed by bare name from the cache directory.
    const trf = `${path.basename(out)}.trf`;
    const range = ['-ss', start.toFixed(6), '-t', duration.toFixed(6), '-i', file];
    const progress = ['-progress', 'pipe:1', '-nostats'];
    try {
      // A stopped ffmpeg closes with code null (the analysis then throws, the second pass's finishOutput
      // deletes its part file and throws); stopped between the passes, run rejects before it starts one.
      const detect = await run(
        ffmpegPath(),
        ['-hide_banner', '-loglevel', 'error', '-y', ...range, '-map', '0:v:0', '-vf', [...pad, `vidstabdetect=shakiness=6:accuracy=15:result=${trf}`].join(','), ...progress, '-f', 'null', '-'],
        { cwd: dir, onStdout: progressReader(duration, onProgress, 0, 0.45), signal },
      );
      if (detect.code !== 0) throw new Error(tailLog(detect.stderr) || 'Motion analysis failed');
      const vf = [
        ...pad,
        `vidstabtransform=input=${trf}:smoothing=${smoothing}:optzoom=${opts.zoom ? 1 : 0}:zoomspeed=0.2:interpol=bicubic:crop=black`,
        'unsharp=5:5:0.6:3:3:0.3',
        'format=yuv420p',
      ].join(',');
      const tmp = `${out}.part.mp4`;
      const r = await run(
        ffmpegPath(),
        [
          '-hide_banner', '-loglevel', 'error', '-y', ...range,
          '-map', '0:v:0', '-map', '0:a:0?', '-vf', vf,
          ...(await videoEncoderArgs(17)), '-c:a', 'aac', '-b:a', '192k',
          '-movflags', '+faststart', ...progress, tmp,
        ],
        { cwd: dir, onStdout: progressReader(duration, onProgress, 0.45, 0.55), signal },
      );
      await finishOutput(tmp, out, r, 'Stabilization');
      onProgress(1);
      return out;
    } finally {
      await fs.promises.unlink(path.join(dir, trf)).catch(() => undefined);
    }
  }, { signal, front: true });
}

/**
 * Slow-motion copy of a source range with the in-between frames made up, so
 * that slowing the clip down stays smooth instead of stuttering: `factor`
 * times as many frames, lasting `factor` times as long at the source's frame
 * rate. 'flow' estimates how the picture moves between frames (slow to work
 * out), 'blend' cross-fades neighbouring frames (fast). The copy has no sound.
 * Aborting `signal` stops ffmpeg: the call then fails and leaves no file.
 */
export async function slowMotion(
  file: string,
  start: number,
  duration: number,
  factor: number,
  mode: 'flow' | 'blend',
  onProgress: (p: number) => void,
  signal?: AbortSignal,
  load?: LoadSpec,
): Promise<string> {
  localInput(file);
  const run = runWith(cleanLoad(load)?.priority);
  const k = Math.max(2, Math.min(8, Math.round(factor)));
  const info = await probe(file);
  const fps = info.fps > 0 ? Math.min(60, info.fps) : 30;
  // The range's length and k are read back from this name (shared/smoothCopy.ts): keep the two in step.
  const tag = `${Math.round(start * 1000)}_${Math.round(duration * 1000)}_${k}${mode}`;
  const out = await cachePath(file, `.slow${tag}.mp4`);
  if (exists(out)) return out;
  // Waits for its turn (Settings → Performance); Cancel takes it out of the queue.
  return withJobSlot(async () => {
    const interpolate = mode === 'flow' ? `minterpolate=fps=${(fps * k).toFixed(4)}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1` : `minterpolate=fps=${(fps * k).toFixed(4)}:mi_mode=blend`;
    // Motion estimation on a picture larger than Full HD would take minutes per second of video.
    // The encoders take only even sizes: an odd width up to Full HD (853×480) becomes the next even one
    // (854×480; the height follows with -2). Every other width keeps the expression it always had.
    const width = info.width > 0 && info.width <= 1920 && info.width % 2 === 1 ? String(info.width + 1) : `'min(iw,1920)'`;
    const vf = [`scale=${width}:-2:flags=bicubic`, interpolate, `setpts=${k}*PTS`, 'format=yuv420p'].join(',');
    const tmp = `${out}.part.mp4`;
    const r = await run(
      ffmpegPath(),
      [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-ss', start.toFixed(6), '-t', duration.toFixed(6), '-i', file,
        '-map', '0:v:0', '-an', '-vf', vf, '-r', fps.toFixed(4),
        ...(await videoEncoderArgs(16)), '-movflags', '+faststart', '-progress', 'pipe:1', '-nostats', tmp,
      ],
      // A stopped ffmpeg closes with code null: finishOutput then deletes the part file and throws.
      { onStdout: progressReader(duration * k, onProgress), signal },
    );
    await finishOutput(tmp, out, r, 'Slow motion');
    onProgress(1);
    return out;
  }, { signal, front: true });
}

const MP4_VIDEO = new Set(['h264', 'hevc', 'av1', 'vp9', 'mpeg4']);
/** Seconds afftdn hands its sound out late (the same at every sample rate). */
const AFFTDN_DELAY = 0.025;
/** Seconds arnndn hands its sound out late: one 480-sample frame at its 48 kHz (measured with impulses). */
const ARNNDN_DELAY = 0.01;
/**
 * Seconds of silence put before the sound for arnndn. It does not prevent arnndn's fault (neuralAttempt; measured
 * with 0, 0.1 and 1 s), but every good copy made so far has it: with it a good copy is the same bytes as before.
 */
const ARNNDN_PREROLL = 0.1;
/** arnndn's sample rate, the samples in one of its frames, and where the cleaned sound starts in its output. */
const ARNNDN_RATE = 48000;
const ARNNDN_FRAME = 480;
const ARNNDN_CUT = Math.round((ARNNDN_PREROLL + ARNNDN_DELAY) * ARNNDN_RATE);
/** The bundled RNNoise model: Xiph's original (BSD 3-Clause), see rnnoise/README.md. */
const RNNOISE_MODEL = 'std.rnnn';

/**
 * Starts the message of the error denoise gives when the model's file is not there (or is empty), followed by its
 * path. The renderer shows a translated text for it (store/readFail.ts reasonKey): keep the same text there.
 */
export const RNNOISE_MISSING = 'KADRO_RNNOISE_MISSING';
/**
 * Starts the message of the error denoise gives when the neural method cannot be trusted with this sound, and no copy
 * is left: none of its attempts came out proved clean (neuralCopy; a later try may work), or the sound changes its
 * format midway (neuralAttempt). The file is not to blame, and the classic method can still clean it.
 */
export const RNNOISE_UNRELIABLE = 'KADRO_RNNOISE_UNRELIABLE';

/** The part of the progress bar that the neural method's first pass (samplesAt48k) takes; the copy takes the rest. */
const RNNOISE_COUNT_SHARE = 0.1;
/** Where the bar stands when the first attempt at the neural copy has passed all its sound; a later one takes half of what is left. */
const RNNOISE_FIRST_END = 0.9;
/**
 * Attempts at one neural copy. About 1 attempt in 80 is faulty here (neuralAttempt), each on its own: a second one
 * is then needed, and all eight fail once in 10^15 copies. Where arnndn fails half the time (seen in other commands,
 * not in this one) it is 1 copy in 256, told as an error.
 */
const RNNOISE_TRIES = 8;
/**
 * The attempts (counted from 0) before which arnndn gets a fresh copy of ffmpeg.exe to run from (ffmpegCopy.ts). Attempts
 * are not always independent: rarely, the bundled file gets into a state where its arnndn is stuck in every run, for
 * hours, while copies of it with the same bytes work. Three stuck attempts in a row point to that. A second new copy
 * serves the last two, as nothing says that the first one cannot get into the same state.
 */
const RNNOISE_FRESH_AT: readonly number[] = [3, 6];
/** The canary (neuralAttempt): 4 s of noise after the sound; its last second but 0.1 s is measured. */
const CANARY_LEN = 4 * ARNNDN_RATE;
const CANARY_FROM = 3 * ARNNDN_RATE;
const CANARY_SPAN = 0.9 * ARNNDN_RATE;
/** A canary less than this far (dB) from what a stuck network gives marks the attempt faulty: −120 measured stuck, −0.1 working. */
const CANARY_STUCK_DB = -60;

/** The RNNoise model's folder: next to the program when installed, in the project while developing (as the mods catalog). */
function rnnoiseDir(): string {
  return app.isPackaged ? path.join(process.resourcesPath, 'rnnoise') : path.join(app.getAppPath(), 'rnnoise');
}

/**
 * The sample count in astats' own report, from the log of samplesAt48k; NaN when there is none. The log also holds the
 * file's tags, which can say anything: only astats' lines are read, the last one is the report, and none counts that is
 * far above the probed `duration` (0: not known), unless there is no other. There is much room, as that can be a wrong
 * guess: a raw AAC file of five minutes, loud at its start and then silent, is probed as 11 s, and one of two hours as
 * two and a half minutes. When every count is above it, the last line is still the one ffmpeg wrote.
 * A sound whose format changes midway has a report for each part, as ffmpeg then starts its filters anew: no count is
 * then the whole sound's. The longest is taken when the last is shorter than the file; whether the parts it leaves out
 * are too much to lose is told against the decoded sound (neuralAttempt).
 */
function reportedSamples(log: string, duration: number): number {
  const most = duration > 0 ? (duration * 10 + 3600) * ARNNDN_RATE : Infinity;
  const all = filterLines(log, 'astats')
    .map((l) => Number(/^Number of samples:\s*(\d+)/.exec(l.rest)?.[1]))
    .filter((n) => n > 0);
  const near = all.filter((n) => n <= most);
  const counts = near.length ? near : all.slice(-1);
  const last = counts.at(-1) ?? NaN;
  return last >= duration * 0.9 * ARNNDN_RATE ? last : counts.reduce((a, b) => Math.max(a, b), last);
}

/**
 * Samples of a file's first sound stream after `lead`, at 48 kHz, read as the copy reads it (a decode-only pass: quick
 * for a short file, but it reads the whole sound, so it reports its progress as the first RNNOISE_COUNT_SHARE of the bar).
 */
async function samplesAt48k(run: ReturnType<typeof runWith>, file: string, lead: string, duration: number, onProgress: (p: number) => void, signal?: AbortSignal): Promise<number> {
  const af = `${lead},aresample=48000,astats=measure_perchannel=none:measure_overall=Number_of_samples`;
  const r = await run(
    ffmpegPath(),
    ['-hide_banner', '-nostats', ...soundSeek(file, 0), '-i', file, '-map', '0:a:0', '-af', af, '-progress', 'pipe:1', '-f', 'null', '-'],
    { onStdout: progressReader(duration, onProgress, 0, RNNOISE_COUNT_SHARE), signal },
  );
  const n = reportedSamples(r.stderr, duration);
  if (r.code !== 0 || !(n > 0)) throw new Error(tailLog(r.stderr) || 'Noise reduction: the sound could not be read');
  // The pass is done, however little of it was reported (a short file is read before ffmpeg's second report).
  onProgress(RNNOISE_COUNT_SHARE);
  return n;
}

let canary: Float32Array | null = null;
/**
 * The canary: noise up to 16 kHz at −45 dBFS, the same on every run (xorshift white noise through an 8th-order
 * Butterworth low-pass). Of the bands and levels tried, a working network leaves this one alone the least, whatever
 * sound came before it; under −65 dBFS arnndn takes a frame for silence and does not run its network on it.
 */
function rnnoiseCanary(): Float32Array {
  if (canary) return canary;
  const x = new Float64Array(CANARY_LEN);
  let s = 0x9e3779b9;
  for (let i = 0; i < x.length; i++) {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    x[i] = s / 2147483648 - 1;
  }
  for (let k = 0; k < 4; k++) {
    const q = 1 / (2 * Math.cos((Math.PI * (2 * k + 1)) / 16));
    const w = (2 * Math.PI * 16000) / ARNNDN_RATE;
    const alpha = Math.sin(w) / (2 * q);
    const a0 = 1 + alpha;
    const b0 = (1 - Math.cos(w)) / 2 / a0;
    const b1 = (1 - Math.cos(w)) / a0;
    const a1 = (-2 * Math.cos(w)) / a0;
    const a2 = (1 - alpha) / a0;
    let x1 = 0;
    let x2 = 0;
    let y1 = 0;
    let y2 = 0;
    for (let i = 0; i < x.length; i++) {
      const v = b0 * x[i] + b1 * x1 + b0 * x2 - a1 * y1 - a2 * y2;
      x2 = x1;
      x1 = x[i];
      y2 = y1;
      y1 = v;
      x[i] = v;
    }
  }
  let e = 0;
  for (let i = CANARY_FROM; i < x.length; i++) e += x[i] * x[i];
  const gain = 10 ** (-45 / 20) / Math.sqrt(e / (x.length - CANARY_FROM));
  canary = new Float32Array(x.length);
  for (let i = 0; i < x.length; i++) canary[i] = x[i] * gain;
  return canary;
}

let canaryTaps: Float64Array | null = null;
/**
 * What the canary's two sounds are compared through: a 15 kHz low-pass (Blackman, 255 taps; arnndn passes nothing over
 * 20 kHz) with a first difference folded in (arnndn's high-pass, kept in single floats, hums at its 15 Hz by −70 dB).
 */
function canaryFilter(): Float64Array {
  if (canaryTaps) return canaryTaps;
  const n = 255;
  const fc = 15000 / ARNNDN_RATE;
  const h = new Float64Array(n + 1);
  for (let k = 0; k < n; k++) {
    const m = k - (n - 1) / 2;
    const window = 0.42 - 0.5 * Math.cos((2 * Math.PI * k) / (n - 1)) + 0.08 * Math.cos((4 * Math.PI * k) / (n - 1));
    h[k] = (m === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * m) / (Math.PI * m)) * window;
  }
  canaryTaps = new Float64Array(n + 1);
  for (let k = 0; k <= n; k++) canaryTaps[k] = h[k] - (k ? h[k - 1] : 0);
  return canaryTaps;
}

/**
 * How far, in dB and per channel, arnndn's output for the canary is from what its network gives when its state is NaN
 * (every band gain 1): `mix` × the canary through arnndn's own high-pass + (1 − mix) × the canary, one frame late.
 * Measured against that high-passed part, so the strength does not change it: about −120 for a stuck network, about 0
 * for a working one. `tail` is arnndn's output from the canary's first sample on, the channels interleaved.
 */
function canaryDistance(tail: Float32Array, channels: number, mix: string): number[] {
  const c = rnnoiseCanary();
  const taps = canaryFilter();
  const fr = Math.fround;
  // arnndn's high-pass and mix, step for step in single floats (af_arnndn.c: biquad, frame_synthesis)
  const a0 = fr(-1.99599);
  const a1 = fr(0.996);
  const wet = fr(parseFloat(mix));
  const dry = fr(1 - wet);
  const from = CANARY_FROM - taps.length;
  const n = CANARY_SPAN + taps.length;
  const passed = new Float64Array(n);
  const kept = new Float64Array(n);
  let m0 = 0;
  let m1 = 0;
  for (let i = 0; i < from + n; i++) {
    const xi = fr(c[i] * 32768);
    const yi = fr(xi + m0);
    m0 = fr(m1 + fr(fr(-2 * xi) - fr(a0 * yi)));
    m1 = fr(xi - fr(a1 * yi));
    if (i >= from) {
      passed[i - from] = fr(fr(yi / 32768) * wet);
      kept[i - from] = fr(c[i] * dry);
    }
  }
  const distance: number[] = [];
  for (let ch = 0; ch < channels; ch++) {
    let differs = 0;
    let level = 0;
    // every 8th sample is plenty for a level
    for (let i = 0; i + taps.length <= n; i += 8) {
      let d = 0;
      let p = 0;
      for (let j = 0; j < taps.length; j++) {
        const stuck = passed[i + j];
        d += taps[j] * (tail[(from + i + j + ARNNDN_FRAME) * channels + ch] - (stuck + kept[i + j]));
        p += taps[j] * stuck;
      }
      differs += d * d;
      level += p * p;
    }
    distance.push(10 * Math.log10(differs / level + 1e-30));
  }
  return distance;
}

/**
 * The channel count of a float WAV stream at 48 kHz and where its samples start, from the stream's first bytes; null
 * while they are not all there. (ffmpeg writes the sizes it does not know yet as 0xFFFFFFFF and reads them so.)
 */
function wavHead(b: Buffer): { data: number; channels: number } | null {
  if (b.length < 12) return null;
  if (b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WAVE') throw new Error('Noise reduction: the sound could not be read');
  let at = 12;
  let channels = 0;
  while (at + 8 <= b.length) {
    const id = b.toString('latin1', at, at + 4);
    const size = b.readUInt32LE(at + 4);
    if (id === 'data') {
      if (!channels) throw new Error('Noise reduction: the sound could not be read');
      return { data: at + 8, channels };
    }
    if (id === 'fmt ') {
      if (at + 24 > b.length) return null;
      const tag = b.readUInt16LE(at + 8);
      channels = b.readUInt16LE(at + 10);
      // float samples (3, or 0xFFFE with the layout's speakers), 32 bits, arnndn's rate
      if ((tag !== 3 && tag !== 0xfffe) || b.readUInt32LE(at + 12) !== ARNNDN_RATE || b.readUInt16LE(at + 22) !== 32 || !channels) {
        throw new Error('Noise reduction: the sound could not be read');
      }
    }
    at += 8 + size + (size & 1);
  }
  return null;
}

interface NeuralJob {
  file: string;
  /** The part file the attempt writes. */
  tmp: string;
  /** The filter that puts the sound in its place (denoise). */
  lead: string;
  /** The sound's length at 48 kHz (samplesAt48k). */
  samples: number;
  mix: string;
  video: boolean;
  ext: string;
  /** The model's folder. */
  models: string;
  priority?: LoadPriority;
  signal?: AbortSignal;
}

/**
 * One attempt at the neural copy; resolves true when the copy in `tmp` is proved clean, false when it is not (the
 * canary came out as from a stuck network). Why it is made this way:
 *
 * FFmpeg 6.1.1's arnndn reads two floats of its stack that it never set (its dct() takes 24 values from arrays of 22).
 * When those bytes happen to read as NaN or Inf, the network's state turns NaN and stays NaN to the end of the stream:
 * every band gain is then 1 and the sound passes uncleaned from some 10 ms frame on, to the last sample, in that
 * channel. It happens at random, about once in 80 runs of this command (half the runs of others), under load or not,
 * and no option, lead or filter around arnndn prevents it. So each attempt carries its
 * own proof. Three ffmpeg run at once, joined through this process:
 *  1. decodes the sound as the single command did (the lead, the silence first, the 10 ms after) to 48 kHz floats;
 *  2. runs arnndn and nothing else, the same for every kind of file. It is handed the sound, zeros up to a whole
 *     frame (as arnndn itself pads its last one) and the canary;
 *  3. encodes the cleaned samples of the sound, `samples` of them from ARNNDN_CUT on, next to the copied picture.
 * A state that turned NaN cannot turn back, so a network that still worked on the canary worked on all the sound
 * before it. The cleaned sound is the single command's, sample for sample, and the file is the same bytes (but for
 * two packet times of a Vorbis source and a WebM's own random id).
 * `cleanerPath` is the ffmpeg that runs arnndn (2): the bundled one, or a fresh copy of it (neuralCopy).
 */
function neuralAttempt(job: NeuralJob, cleanerPath: string, onPart: (part: number) => void): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    if (job.signal?.aborted) {
      reject(new Error('Cancelled'));
      return;
    }
    const { file, samples, mix } = job;
    const quiet = ['-hide_banner', '-loglevel', 'error'];
    const one = ['-threads', '1'];
    const decode = [
      ...quiet, '-nostdin', ...soundSeek(file, 0), ...one, '-i', file, '-map', '0:a:0', '-vn', '-map_metadata', '-1',
      '-af', `${job.lead},adelay=delays=${ARNNDN_PREROLL * 1000}:all=1,apad=pad_dur=${ARNNDN_DELAY},aformat=sample_fmts=fltp:sample_rates=${ARNNDN_RATE}`,
      '-c:a', 'pcm_f32le', '-f', 'wav', 'pipe:1',
    ];
    // The model is opened by bare name from its folder (the working directory): a Windows path would need escaping
    // in the filter. `mix` keeps 10^(-nr/20) of the original sound under the cleaned one.
    const clean = [...quiet, '-filter_threads', '1', '-f', 'wav', '-i', 'pipe:0', '-af', `arnndn=m=${RNNOISE_MODEL}:mix=${mix}`, '-f', 'f32le', 'pipe:1'];
    // The file is the first input here too: its tags and chapters go to the copy as before, and the sound stream's
    // own tags are asked for by name (the piped sound has none; `encoder=` drops the source encoder's name, as before).
    const encode = [...quiet, '-y', '-nostdin', ...one, '-i', file, ...one, '-f', 'wav', '-i', 'pipe:0'];
    if (job.video) encode.push('-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-map_metadata:s:v:0', '0:s:v:0');
    else encode.push('-map', '1:a:0', '-vn');
    encode.push('-map_metadata:s:a:0', '0:s:a:0', '-metadata:s:a:0', 'encoder=', ...(job.ext === '.webm' ? ['-c:a', 'libopus'] : ['-c:a', 'aac']), '-b:a', '192k');
    if (job.ext !== '.mkv' && job.ext !== '.webm') encode.push('-movflags', '+faststart');
    encode.push(...one, job.tmp);

    const stages: ChildProcess[] = [];
    const logs = ['', '', ''];
    const codes: (number | null | undefined)[] = [undefined, undefined, undefined];
    const logOpen = [true, true, true];
    let cause: Error | null = null;
    let cleanedEnd = false;
    let settled = false;
    /** The first thing that went wrong ends the attempt: every ffmpeg is stopped, and the attempt fails once all are gone. */
    const fail = (e: Error): void => {
      cause ??= e;
      for (const p of stages) p.kill();
    };
    const onAbort = (): void => fail(new Error('Cancelled'));
    let channels = 0;
    let fed = 0;
    let padded = 0;
    let got = 0;
    const tail: Buffer[] = [];
    const finish = (): void => {
      if (settled || codes.includes(undefined) || logOpen.includes(true) || !(cleanedEnd || cause)) return;
      settled = true;
      job.signal?.removeEventListener('abort', onAbort);
      if (cause) {
        for (const p of stages) {
          p.stdin?.destroy();
          p.stdout?.destroy();
        }
        reject(cause);
        return;
      }
      if (got !== (padded + CANARY_LEN) * 4 * channels) {
        reject(new Error('Noise reduction failed'));
        return;
      }
      const bytes = Buffer.concat(tail);
      const floats = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
      resolve(canaryDistance(floats, channels, mix).every((d) => d > CANARY_STUCK_DB));
    };
    try {
      for (const [program, args, cwd] of [[ffmpegPath(), decode, undefined], [cleanerPath, clean, job.models], [ffmpegPath(), encode, undefined]] as const) {
        const p = spawn(program, [...args], { windowsHide: true, cwd, stdio: [stages.length ? 'pipe' : 'ignore', stages.length < 2 ? 'pipe' : 'ignore', 'pipe'] });
        applyPriority(p, job.priority);
        stages.push(p);
      }
    } catch (e) {
      for (const p of stages) p.kill();
      reject(e);
      return;
    }
    const [reader, cleaner, writer] = stages;
    stages.forEach((p, i) => {
      p.stderr?.on('data', (d: Buffer) => {
        logs[i] = (logs[i] + d.toString()).slice(-8000);
      });
      p.stderr?.on('close', () => {
        logOpen[i] = false;
        finish();
      });
      p.on('error', (e) => {
        // not started: no exit follows
        codes[i] ??= -1;
        logOpen[i] = false;
        fail(e);
        finish();
      });
      p.on('exit', (code) => {
        codes[i] = code;
        // A stopped ffmpeg ends with code null; one that failed says why. The encoder may not end before its sound does.
        if (code !== 0 || (i === 2 && !writer.stdin?.writableEnded)) fail(new Error(tailLog(logs[i]) || 'Noise reduction failed'));
        finish();
      });
    });
    // A pipe whose reader is gone: the reader's exit code tells it.
    for (const s of [reader.stdout, cleaner.stdin, cleaner.stdout, writer.stdin]) s?.on('error', () => undefined);
    job.signal?.addEventListener('abort', onAbort, { once: true });
    if (job.signal?.aborted) onAbort();

    /** Hands a chunk on; the source waits while the target is full (not after its last chunk: no 'drain' follows end()). */
    const pass = (from: Readable, to: Writable, chunk: Buffer, last = false): void => {
      const ok = to.write(chunk);
      if (last) to.end();
      else if (!ok) {
        from.pause();
        to.once('drain', () => from.resume());
      }
    };
    // 1 → 2: the WAV head (to the encoder too), the sound, then zeros up to a whole frame and the canary.
    let head = Buffer.alloc(0);
    reader.stdout!.on('data', (chunk: Buffer) => {
      let d = chunk;
      if (!channels) {
        head = Buffer.concat([head, d]);
        let h: ReturnType<typeof wavHead>;
        try {
          h = wavHead(head);
          if (!h && head.length > 1 << 20) throw new Error('Noise reduction: the sound could not be read');
        } catch (e) {
          fail(e as Error);
          return;
        }
        if (!h) return;
        channels = h.channels;
        cleaner.stdin!.write(head.subarray(0, h.data));
        writer.stdin!.write(head.subarray(0, h.data));
        d = head.subarray(h.data);
        head = Buffer.alloc(0);
        if (!d.length) return;
      }
      fed += d.length;
      pass(reader.stdout!, cleaner.stdin!, d);
    });
    reader.stdout!.on('end', () => {
      if (cause) return;
      if (!channels || fed % (4 * channels)) {
        fail(new Error(tailLog(logs[0]) || 'Noise reduction: the sound could not be read'));
        return;
      }
      // An error thrown here would leave the attempt (nothing else catches it) and never end it.
      try {
        const have = fed / (4 * channels);
        // The zeros only round the sound up: a count more than a second past what was decoded is not this sound's.
        if (ARNNDN_CUT + samples - have > ARNNDN_RATE) throw new Error('Noise reduction: the sound could not be read');
        // A count more than a second short is one part's of a sound that changes its format midway (reportedSamples): the
        // copy would go silent where that part's length ends. Refused; the classic method keeps such a sound whole.
        if (have - ARNNDN_CUT - samples > ARNNDN_RATE) throw new Error(`${RNNOISE_UNRELIABLE}: the sound changes its format midway`);
        padded = Math.ceil(Math.max(have, ARNNDN_CUT + samples) / ARNNDN_FRAME) * ARNNDN_FRAME;
        const c = rnnoiseCanary();
        const all = new Float32Array(c.length * channels);
        for (let i = 0; i < c.length; i++) for (let ch = 0; ch < channels; ch++) all[i * channels + ch] = c[i];
        cleaner.stdin!.write(Buffer.alloc((padded - have) * 4 * channels));
        cleaner.stdin!.end(Buffer.from(all.buffer));
      } catch (e) {
        fail(e as Error);
      }
    });
    // 2 → 3: the samples from ARNNDN_CUT on, `samples` of them, go to the encoder; the canary's are kept for the test.
    let reported = 0;
    cleaner.stdout!.on('data', (d: Buffer) => {
      const a = ARNNDN_CUT * 4 * channels;
      const b = (ARNNDN_CUT + samples) * 4 * channels;
      const at = got;
      got += d.length;
      if (at < b && got > a) {
        pass(cleaner.stdout!, writer.stdin!, d.subarray(Math.max(0, a - at), Math.min(d.length, b - at)), got >= b);
        const now = Date.now();
        if (now - reported >= 200) {
          reported = now;
          onPart(Math.min(0.999, (got - a) / (b - a)));
        }
      }
      // arnndn gives nothing of the canary before it has read it, and `padded` is known by then
      const canaryAt = padded * 4 * channels;
      if (padded && got > canaryAt) tail.push(d.subarray(Math.max(0, canaryAt - at)));
    });
    cleaner.stdout!.on('end', () => {
      cleanedEnd = true;
      if (!writer.stdin!.writableEnded) writer.stdin!.end();
      finish();
    });
  });
}

/**
 * The neural copy of `job.file` at `out`: attempts (neuralAttempt) until one is proved clean, which alone is renamed
 * into the cache. A faulty attempt's file is deleted; after RNNOISE_TRIES of them the call fails with RNNOISE_UNRELIABLE
 * and leaves nothing. The bar goes on from where it stands in every attempt, and never back.
 * From the fourth attempt on arnndn runs from a fresh copy of ffmpeg.exe (RNNOISE_FRESH_AT), which is deleted when the
 * call ends. Where that copy cannot be written, or an attempt from it fails (a PC may forbid programs in the temp
 * folder), the bundled file makes that attempt and those up to the next copy: the copy can help, but never fail the call.
 */
async function neuralCopy(job: NeuralJob, out: string, onProgress: (p: number) => void): Promise<void> {
  const drop = (): Promise<void> => whileHeld(() => fs.promises.unlink(job.tmp)).catch(() => undefined);
  /** The path of the fresh copy of ffmpeg.exe in use; null while the bundled one runs arnndn. */
  let fresh: string | null = null;
  const dropFresh = async (): Promise<void> => {
    if (fresh) await removeFfmpegCopy(fresh);
    fresh = null;
  };
  let from = RNNOISE_COUNT_SHARE;
  let bar = from;
  // An attempt made again with the bundled file starts over: the bar waits where it stands.
  const report = (p: number): void => {
    bar = Math.max(bar, p);
    onProgress(bar);
  };
  const make = async (cleanerPath: string, span: number): Promise<boolean> => {
    try {
      return await neuralAttempt(job, cleanerPath, (part) => report(from + span * part));
    } catch (e) {
      await drop();
      throw e;
    }
  };
  try {
    for (let attempt = 0; attempt < RNNOISE_TRIES; attempt++) {
      const span = attempt === 0 ? RNNOISE_FIRST_END - from : (1 - from) / 2;
      if (RNNOISE_FRESH_AT.includes(attempt)) {
        await dropFresh();
        // Cancelled while it is written: none is given, and the attempt then ends the call before it starts anything.
        fresh = await writeFfmpegCopy(job.signal);
      }
      let clean: boolean;
      try {
        clean = await make(fresh ?? ffmpegPath(), span);
      } catch (e) {
        if (!fresh || job.signal?.aborted) throw e;
        await dropFresh();
        clean = await make(ffmpegPath(), span);
      }
      if (clean) {
        if (!exists(job.tmp)) throw new Error('Noise reduction failed');
        await renameRetrying(job.tmp, out);
        return;
      }
      await drop();
      from += span;
      report(from);
    }
  } finally {
    await dropFresh();
  }
  throw new Error(`${RNNOISE_UNRELIABLE}: the neural clean-up could not be verified in ${RNNOISE_TRIES} attempts`);
}

/** A cleaned copy being made: what stops it, who waits for it (each with its own progress), and where its bar stands. */
interface DenoiseJob {
  done: Promise<string>;
  stop: AbortController;
  callers: Set<(p: number) => void>;
  progress: number | null;
}
/** Cleaned copies being made, by their file: a second request for one joins the job making it (two would write one part file). */
const denoiseJobs = new Map<string, DenoiseJob>();

/** Starts the one job that makes `out` (in this call); `make` gets the job's own stop signal and progress. */
function startDenoise(out: string, make: (report: (p: number) => void, stop: AbortSignal) => Promise<string>, signal?: AbortSignal): DenoiseJob {
  const stop = new AbortController();
  if (signal?.aborted) stop.abort();
  const callers: DenoiseJob['callers'] = new Set();
  const report = (p: number): void => {
    job.progress = p;
    for (const hear of callers) hear(p);
  };
  const job: DenoiseJob = { done: Promise.resolve(out), stop, callers, progress: null };
  job.done = make(report, stop.signal).finally(() => denoiseJobs.delete(out));
  denoiseJobs.set(out, job);
  return job;
}

/**
 * Waits for `job` as one of its callers and hears its progress, from where it stands. A caller that cancels while
 * others wait is told so at once and the job goes on; the last one stops it, and its call ends when the job has ended.
 */
function joinDenoise(job: DenoiseJob, onProgress: (p: number) => void, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    // One of its own for each call: two calls may pass the same function.
    const hear = (p: number): void => onProgress(p);
    const leave = (): void => {
      job.callers.delete(hear);
      if (job.callers.size) reject(new Error('Cancelled'));
      else job.stop.abort();
    };
    job.callers.add(hear);
    job.done.then(resolve, reject).finally(() => signal?.removeEventListener('abort', leave));
    if (signal?.aborted) return leave();
    signal?.addEventListener('abort', leave, { once: true });
    if (job.progress !== null) onProgress(job.progress);
  });
}

/**
 * Copy of a file with background noise removed from its audio. The video stream
 * is copied untouched, so timing and quality are unchanged. The cleaned sound
 * stays where it was: it is read from the file's start as the export and the beat
 * search read it (soundSeek), sound that starts later than the picture keeps that
 * lead as silence, and afftdn's delay is taken off the front and added as
 * silence at the end. A transparent VP8/VP9 video is copied into a
 * WebM (Opus sound), the one container that keeps its alpha, and a QuickTime
 * picture (ProRes, QuickTime Animation) into a QuickTime file. Copies made before
 * ('.dn<nr>[v].<ext>': sound 25 ms late, a transparent VP9 made opaque) are not
 * used again. The neural method (RNNoise) gets copies of its own ('.rnn<nr>-std.<ext>'): the sound is cleaned by
 * arnndn with the bundled model, cut to its own length (arnndn rounds up to whole frames) and kept in place (the
 * silence put first goes with arnndn's delay), and only a copy proved clean is kept (neuralCopy).
 * Aborting `signal` stops ffmpeg: the call then fails and leaves no file. Requests for the same copy at the same time
 * share one job, with the first one's `load`; it is stopped when all of them are aborted (joinDenoise).
 */
export async function denoise(file: string, opts: DenoiseOptions, onProgress: (p: number) => void, signal?: AbortSignal, load?: LoadSpec): Promise<string> {
  localInput(file);
  const priority = cleanLoad(load)?.priority;
  const run = runWith(priority);
  const info = await probe(file);
  const strength = Math.max(0, Math.min(100, opts.strength));
  const nr = Math.round(6 + strength * 0.3);
  const neural = opts.method === 'neural';
  // The neural method has no filters here but the lead: arnndn runs in an ffmpeg of its own (neuralAttempt).
  const filters = neural ? [] : [`afftdn=nr=${nr}:nf=-50:tn=1`];
  if (opts.voice && !neural) filters.unshift('highpass=f=80', 'lowpass=f=14000');
  // Sound that starts later in the file than its picture (soundLead) keeps its place: as the export lays
  // such a clip out, aresample fills the time up to the first sample with silence (first_pts), and the
  // copy's sound then starts with the file. Sound that starts with the file starts at its first sample,
  // wherever the file puts it (an Opus WebM a few ms before its picture). The cut is then exactly
  // afftdn's delay (arnndn's cut is ARNNDN_CUT).
  const late = (await soundLead(file)) > LATE_SOUND;
  filters.unshift(late ? 'aresample=async=1:first_pts=0' : 'asetpts=PTS-STARTPTS');
  if (!neural) filters.push(`atrim=start=${AFFTDN_DELAY}`, 'asetpts=PTS-STARTPTS', `apad=pad_dur=${AFFTDN_DELAY}`);
  const video = info.kind === 'video';
  const alphaWebm = video && info.hasAlpha && (info.videoCodec === 'vp9' || info.videoCodec === 'vp8');
  // A QuickTime picture (ProRes, QuickTime Animation) stays in a QuickTime file: Matroska cannot hold
  // QuickTime Animation (its copy would not decode).
  const quickTime = /(^|,)mov(,|$)/.test(info.container);
  const ext = !video ? '.m4a' : alphaWebm ? '.webm' : MP4_VIDEO.has(info.videoCodec ?? '') ? '.mp4' : quickTime ? '.mov' : '.mkv';
  const out = await cachePath(file, neural ? `.rnn${nr}-${path.parse(RNNOISE_MODEL).name}${ext}` : `.dn${nr}${opts.voice ? 'v' : ''}s${ext}`);
  // Nothing is awaited between the last look at the copy and the start of its job: no other request gets in between.
  for (;;) {
    if (exists(out)) return out;
    const running = denoiseJobs.get(out);
    if (!running) break;
    if (!running.stop.signal.aborted) return joinDenoise(running, onProgress, signal);
    // Stopped, and still removing its part file: this request makes the copy after it.
    await running.done.catch(() => undefined);
  }
  const models = neural ? rnnoiseDir() : null;
  if (models && !exists(path.join(models, RNNOISE_MODEL))) throw new Error(`${RNNOISE_MISSING}: ${path.join(models, RNNOISE_MODEL)}`);
  // Waits for its turn (Settings → Performance); Cancel takes it out of the queue.
  const make = (report: (p: number) => void, stop: AbortSignal): Promise<string> => withJobSlot(async () => {
    const tmp = `${out}.part${ext}`;
    if (models) {
      // The neural method: the sound's length first (the first tenth of the bar), then the copy, attempt by attempt.
      const samples = await samplesAt48k(run, file, filters[0], info.duration, report, stop);
      const mix = (1 - 10 ** (-nr / 20)).toFixed(4);
      await neuralCopy({ file, tmp, lead: filters[0], samples, mix, video, ext, models, priority, signal: stop }, out, report);
      report(1);
      return out;
    }
    // The sound comes from an input of its own, opened as the export opens a clip's sound: next to a copied
    // picture ffmpeg would keep the AAC priming of a Matroska file at its start (21 ms late).
    const args = ['-hide_banner', '-loglevel', 'error', '-y'];
    if (video) args.push('-i', file, ...soundSeek(file, 0), '-i', file, '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy');
    else args.push(...soundSeek(file, 0), '-i', file, '-map', '0:a:0', '-vn');
    args.push('-af', filters.join(','), ...(ext === '.webm' ? ['-c:a', 'libopus'] : ['-c:a', 'aac']), '-b:a', '192k');
    if (ext !== '.mkv' && ext !== '.webm') args.push('-movflags', '+faststart');
    args.push('-progress', 'pipe:1', '-nostats', tmp);
    // A stopped ffmpeg closes with code null: finishOutput then deletes the part file and throws.
    const r = await run(ffmpegPath(), args, { onStdout: progressReader(info.duration, report), signal: stop });
    await finishOutput(tmp, out, r, 'Noise reduction');
    report(1);
    return out;
  }, { signal: stop, front: true });
  return joinDenoise(startDenoise(out, make, signal), onProgress, signal);
}

/**
 * Shot changes in a source range, as seconds from `start`. Frames are scored
 * on a small copy, which is plenty for cut detection and several times faster.
 */
export async function detectScenes(file: string, start: number, duration: number, threshold: number): Promise<number[]> {
  localInput(file);
  const t = Math.min(0.9, Math.max(0.05, threshold));
  const r = await run(ffmpegPath(), [
    '-hide_banner', '-nostats',
    '-ss', Math.max(0, start).toFixed(6), '-t', Math.max(0.1, duration).toFixed(6), '-i', file,
    '-an', '-sn', '-vf', `scale=320:-2,select='gt(scene,${t})',showinfo`, '-f', 'null', '-',
  ]);
  if (r.code !== 0 && !r.stderr.includes('pts_time')) throw new Error(tailLog(r.stderr) || 'Scene detection failed');
  const times: number[] = [];
  const re = /pts_time:([\d.]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(r.stderr))) times.push(Number(m[1]));
  return times.filter((x) => x > 0.2 && x < duration - 0.2);
}

/** EBU R128 integrated loudness (LUFS) and true peak (dBTP) of a source range. */
export async function measureLoudness(file: string, start: number, duration: number): Promise<Loudness> {
  localInput(file);
  const r = await run(ffmpegPath(), [
    '-hide_banner', '-nostats',
    '-ss', Math.max(0, start).toFixed(6), '-t', Math.max(0.05, duration).toFixed(6), '-i', file,
    '-vn', '-af', 'loudnorm=print_format=json', '-f', 'null', '-',
  ]);
  const loudness = parseLoudnorm(r.stderr);
  if (!loudness) throw new Error(tailLog(r.stderr) || 'Loudness analysis failed');
  return loudness;
}

/** Proxies being made, by their file: a second request for one joins the job making it (and hears its progress). */
const proxyJobs = new Map<string, { done: Promise<string>; listeners: Set<(p: number) => void> }>();

/** `make` runs once for the proxy `out` at a time: two writers of one part file would leave a broken proxy. */
function proxyJob(out: string, onProgress: (p: number) => void, make: (report: (p: number) => void) => Promise<string>): Promise<string> {
  const running = proxyJobs.get(out);
  if (running) {
    running.listeners.add(onProgress);
    return running.done;
  }
  const listeners = new Set([onProgress]);
  const done = make((p) => {
    for (const f of listeners) f(p);
  }).finally(() => proxyJobs.delete(out));
  proxyJobs.set(out, { done, listeners });
  return done;
}

/**
 * A proxy's `work` in a job slot (Settings → Performance: job limit, hold during an export). While it waits
 * for its turn its progress is -1 (the media panel says so), and 0 when it starts.
 */
function proxySlot(report: (p: number) => void, work: () => Promise<string>): Promise<string> {
  let waited = false;
  return withJobSlot(
    () => {
      if (waited) report(0);
      return work();
    },
    {
      onQueued: () => {
        waited = true;
        report(-1);
      },
    },
  );
}

/**
 * Transcodes media Chromium cannot play into an H.264/AAC (or AAC-only) proxy. A video
 * with alpha (ProRes 4444, QuickTime Animation, GIF, a VP8/VP9 WebM with alpha, read
 * with libvpx as the export reads it) gets a VP9 WebM with its alpha ('.proxy.webm',
 * Opus sound), so the preview shows it transparent as the export does. It waits for its turn
 * (proxySlot); `load` (Settings → Performance) gives a video's decoder and encoder their threads,
 * and every ffmpeg of it its priority.
 */
export async function proxy(
  file: string,
  kind: MediaKind,
  duration: number,
  onProgress: (p: number) => void,
  load?: LoadSpec,
): Promise<string> {
  localInput(file);
  const l = cleanLoad(load);
  const run = runWith(l?.priority);
  if (kind === 'image') {
    const png = await cachePath(file, '.proxy.png');
    if (exists(png)) return png;
    return proxyJob(png, onProgress, (report) => proxySlot(report, async () => {
      const r = await run(ffmpegPath(), ['-hide_banner', '-loglevel', 'error', '-y', '-i', file, '-frames:v', '1', png]);
      if (r.code !== 0 || !exists(png)) throw new Error(tailLog(r.stderr) || 'Image conversion failed');
      report(1);
      return png;
    }));
  }
  const audioOnly = kind === 'audio';
  // A file ffprobe cannot read gets the H.264 proxy, as before.
  const info = audioOnly ? null : await probe(file).catch(() => null);
  const alpha = !!info?.hasAlpha;
  const ext = audioOnly ? '.m4a' : alpha ? '.webm' : '.mp4';
  const out = await cachePath(file, `.proxy${ext}`);
  if (exists(out)) return out;
  return proxyJob(out, onProgress, (report) => proxySlot(report, async () => {
    const tmp = `${out}.part${ext}`;
    // ffmpeg's own VP8/VP9 decoders drop the alpha plane: such a picture is read with libvpx (alphaDecoder
    // gives nothing for any other file, so its arguments stay as they were).
    const args = ['-hide_banner', '-loglevel', 'error', '-y', ...decoderThreadArgs(kind === 'video' ? l : undefined), ...alphaDecoder(info), '-i', file];
    if (audioOnly) {
      args.push('-vn', '-c:a', 'aac', '-b:a', '192k', '-ac', '2');
    } else if (alpha) {
      // libvpx keeps the alpha plane only without alternate reference frames; the realtime deadline
      // makes it about as fast as the CPU's H.264 (there is no GPU encoder for VP9 here).
      args.push(
        '-map', '0:v:0', '-map', '0:a:0?',
        '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-auto-alt-ref', '0', '-b:v', '0', '-crf', '32',
        '-deadline', 'realtime', '-cpu-used', '8', '-row-mt', '1', ...encoderThreadArgs('libvpx-vp9', l), '-g', '30',
        '-vf', "scale=-2:'min(1080,ih)'",
        '-c:a', 'libopus', '-b:a', '160k', '-ac', '2',
      );
    } else {
      // The GPU encoder makes proxies several times faster when present.
      const gpu = (await hwEncoders()).includes('nvenc');
      const video = gpu
        ? ['-c:v', 'h264_nvenc', '-preset', 'p4', '-rc', 'vbr', '-cq', '23', '-b:v', '0']
        : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22'];
      args.push(
        '-map', '0:v:0', '-map', '0:a:0?',
        ...video, ...encoderThreadArgs(video[1], l), '-pix_fmt', 'yuv420p', '-g', '30',
        '-vf', "scale=-2:'min(1080,ih)'",
        '-c:a', 'aac', '-b:a', '160k', '-ac', '2',
      );
    }
    if (!alpha) args.push('-movflags', '+faststart');
    args.push('-progress', 'pipe:1', '-nostats', tmp);

    const r = await run(ffmpegPath(), args, { onStdout: progressReader(duration, report) });
    await finishOutput(tmp, out, r, 'Proxy transcode');
    report(1);
    return out;
  }));
}
