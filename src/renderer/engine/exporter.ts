// Export: renders every frame with the same compositor as the preview, using
// frames decoded by ffmpeg in the main process, and streams the result to the
// encoder.
//
// The loop is pipelined: while frame N is being read back from the GPU and
// sent to the encoder, frame N+1 is decoded and rendered. Frames travel as
// YUV 4:2:0 in both directions (decoders -> GPU, GPU -> encoder), converted on
// the GPU, which is ~2.7x less data than RGBA.
import { mediaWorker } from './mediaWorker';
import { loadProjectFonts } from './fonts';
import { api } from '../api';
import { t, type I18nKey } from '../i18n';
import {
  mediaUrl,
  type AudioSegment,
  type EncoderChoice,
  type ExportFormat,
  type ExportQuality,
  type ExportResult,
  type ExportStats,
  type LoadSpec,
} from '../../shared/api';
import { clipEnd, emptySlot, mediaMap, projectDuration } from '../core/project';
import { ffmpegWords, PROBLEM_TEXT, problemOf, WORKER_STOPPED, WRITE_PROBLEM_TEXT, writeProblemOf, type ReadProblem, type WriteProblem } from '../core/readProblem';
import { hasCurve, sourceTimeAt, warpSegments } from '../core/speed';
import { audioPlan, resolveScene, tailLength, trimAudioPlan, type LayerPlan } from '../core/scene';
import { previewPath, type Clip, type MediaAsset, type MediaRuntime, type Project, type Track } from '../core/types';
import { beatsForExport, musicWithoutBeats, projectUsesBeat, type ReadIssue } from '../store/beats';
import { useEditor } from '../store/editor';
import { canReadYuv, Compositor, type ReadbackFormat, type ReadbackHandle, type TexSource, type YuvMatrix } from './gl';
import { buildItems, type SourceProvider } from './items';
import { loadLut } from './lut';
import { hasMotionBlur, motionSamples } from './motion';
import { currentLoad, exportPace } from '../store/perf';

/** How often a paused export looks whether it may go on (or was cancelled). */
const PAUSE_POLL_MS = 50;
const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface ExportSettings {
  outPath: string;
  format: ExportFormat;
  width: number;
  height: number;
  fps: number;
  quality: ExportQuality;
  /** Target video bitrate in Mbit/s instead of the quality level. */
  bitrate?: number;
  /** Audio bitrate in kbit/s. */
  audioBitrate?: number;
  encoder?: EncoderChoice;
  /** Export only this part of the timeline (seconds). */
  range?: { start: number; end: number };
}

export interface ExportProgress {
  /** 'beats': waiting for the beat of music that has only just arrived (before any frame). */
  phase: 'beats' | 'render' | 'finish';
  frame: number;
  total: number;
  fps: number;
  etaSeconds: number;
  /** The loop waits for Resume (CancelToken.paused). */
  paused?: boolean;
}

export interface CancelToken {
  cancelled: boolean;
  /** Set by the export window's Pause; the frame loop waits while it is true. */
  paused?: boolean;
}

/**
 * What an export gives back. What it could not read is kept as names and problems, not words: the
 * export window says it in the language it shows (a switch of language changes all of a sentence).
 */
export interface ExportOutcome extends ExportResult {
  /** Music whose sound could not be read, so effects on the beat do not hit on it in the file. */
  beatErrors?: ReadIssue[];
  /**
   * The files not found (gone since they were imported or the project was opened) whose pictures
   * the export left out, as 0.4.1 left them out: their names, each once.
   */
  missing?: string[];
  /**
   * The pictures (images) that are there but could not be read, which the export left out as 0.4.1
   * left them out: their names, each once.
   */
  unreadable?: string[];
  /**
   * A failed export: the file that could not be read or written, and why, or what the encoder
   * said when Kadro cannot name why (`error` says it in words).
   */
  failure?: ExportFailure;
}

export const AUDIO_ONLY: ExportFormat[] = ['mp3', 'wav'];

/** Encoder writes still queued in the main process before the loop waits. */
const MAX_PENDING_SENDS = 2;

/** How long a failed export waits for each step of its clean-up (ms); a cancelled one, the user waiting, less. */
const CLEANUP_MS = 5000;
const CANCEL_CLEANUP_MS = 1000;

/** `work`'s value, or undefined after `ms`: a clean-up that cannot finish must not hold the export. */
function within<T>(work: Promise<T>, ms = CLEANUP_MS): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), ms)));
  return Promise.race([work.catch(() => undefined), late]).finally(() => clearTimeout(timer));
}

/**
 * The waits of one export. race(work) settles as `work` does, or rejects with 'cancelled' once
 * the token is set (looked at every 100 ms), so Cancel ends the export whatever it waits for: the
 * sound being laid out, a decoder, a frame the encoder takes no more of. The work itself goes on,
 * and nothing is kept for a wait once it is settled.
 */
function cancelWatch(token: CancelToken) {
  const waits = new Set<(e: Error) => void>();
  const timer = setInterval(() => {
    if (!token.cancelled || waits.size === 0) return;
    const e = new Error('cancelled');
    for (const stop of [...waits]) stop(e);
    waits.clear();
  }, 100);
  return {
    race<T>(work: Promise<T>): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        if (token.cancelled) {
          work.catch(() => undefined);
          reject(new Error('cancelled'));
          return;
        }
        waits.add(reject);
        work.then(
          (v) => {
            waits.delete(reject);
            resolve(v);
          },
          (e: unknown) => {
            waits.delete(reject);
            reject(e);
          },
        );
      });
    },
    stop: () => clearInterval(timer),
  };
}

/**
 * Time of frame `k` of an export that starts at `rangeStart`. A start on a frame of the export's
 * rate counts frames from there, so each frame falls exactly where the same frame of a full
 * export does (on snapped cuts and hits on the beat) instead of a sum that can land an ulp before
 * it. A full export (rangeStart 0) keeps k / fps bit for bit; any other start keeps the sum.
 */
export function frameTime(rangeStart: number, k: number, fps: number): number {
  const first = Math.round(rangeStart * fps);
  return Math.abs(rangeStart * fps - first) < 1e-6 ? (first + k) / fps : rangeStart + k / fps;
}

/**
 * `asked` with the beat grids found meanwhile in `now`: for media of the same id and path that
 * has no grid in `asked` and whose beat was not removed there, `now`'s grid as it is (weak flag
 * included). Everything else stays as it was asked for.
 */
export function withGridsFrom(asked: Project, now: Project): Project {
  const found = new Map(now.media.map((m) => [m.id, m] as const));
  let changed = false;
  const media = asked.media.map((m) => {
    const n = found.get(m.id);
    if (m.beats || m.beatsOff || !n?.beats || n.path !== m.path) return m;
    changed = true;
    return { ...m, beats: n.beats };
  });
  return changed ? { ...asked, media } : asked;
}

/** Codes the main process sends instead of words, and the words. */
const ERROR_CODES: [string, I18nKey][] = [['KADRO_SOUND_UNREADABLE', 'export.soundUnreadable']];

/** An export's error message with the main process's codes in words. */
export function errorText(message: string): string {
  let s = message;
  for (const [code, key] of ERROR_CODES) if (s.includes(code)) s = s.split(code).join(t(key));
  return s;
}

/** main/paths.ts NOT_LOCAL: a path the main process does not open (the export window says it in words). */
const NOT_LOCAL = 'KADRO_NOT_LOCAL_FILE';

const withoutIpcPrefix = (message: string) => message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

/**
 * A file the export could not read, and why. The export window says it in the language it shows
 * (ExportOutcome.failure); the outcome's error says the same in the language of the export's time.
 */
export interface ReadFailure extends ReadIssue {
  /** 'frames': the picture of a clip (export.decodeFailed); 'sound': a sound file (export.soundFailed). */
  what: 'frames' | 'sound';
}

/** The export's own file could not be written: its name, and why (export.writeFailed). */
export interface WriteFailure {
  what: 'output';
  name: string;
  problem: WriteProblem;
}

/**
 * The encoder stopped for a reason Kadro cannot name: ffmpeg's last words (core/readProblem.ts
 * ffmpegWords), said under export.encoderFailed; none when it said nothing (export.workerStopped).
 */
export interface EncoderFailure {
  what: 'encoder';
  said: string;
}

export type ExportFailure = ReadFailure | WriteFailure | EncoderFailure;

/** A failure in words: "Could not read the frames of “clip.mp4”: the file is damaged or cannot be opened". */
function failureText(f: ExportFailure): string {
  if (f.what === 'output') return t('export.writeFailed', { name: f.name, reason: t(WRITE_PROBLEM_TEXT[f.problem]) });
  if (f.what === 'encoder') return f.said ? t('export.encoderFailed', { err: f.said }) : t('export.workerStopped');
  const reason = t(PROBLEM_TEXT[f.problem]);
  return f.what === 'frames' ? t('export.decodeFailed', { name: f.name, err: reason }) : t('export.soundFailed', { name: f.name, reason });
}

/** The export's file `outPath` could not be written, as the encoder's words (`said`) tell; null when they tell something else. */
function writeFailure(said: string, outPath: string): WriteFailure | null {
  const problem = writeProblemOf(said);
  return problem ? { what: 'output', name: outPath.split(/[\\/]/).pop() || outPath, problem } : null;
}

/** What main/render.ts says when its ffmpeg ended without a word (or the job was gone): nothing of it to show. */
const ENCODER_SILENT = /^(Encoder stopped|ffmpeg exited with code (-?\d+|null)|Unknown export job)$/;

/** A failure of the encoder Kadro cannot name, with what it said (`said`) as it can be shown. */
function encoderSaid(said: string): EncoderFailure {
  return { what: 'encoder', said: ENCODER_SILENT.test(said.trim()) ? '' : ffmpegWords(said) };
}

/** The outcome of an export the encoder failed (`said`: its words, which go to the console in full). */
function encoderFailed(f: WriteFailure | EncoderFailure, said: string): ExportOutcome {
  console.warn(`Kadro: the export failed: ${said}`);
  return { ok: false, error: failureText(f), failure: f };
}

/** The error a file that cannot be read ends the export with. */
class FileFailed extends Error {
  constructor(readonly failure: ReadFailure) {
    super(failureText(failure));
  }
}

/** Why a decoder failed for no fault of its file (its worker stopped), naming the file; a cancel stays as it is. */
function decodeError(e: unknown, m: MediaAsset): unknown {
  if (!(e instanceof Error) || e.message === 'cancelled') return e;
  return new Error(t('export.decodeFailed', { name: m.name, err: withoutIpcPrefix(e.message) }));
}

/**
 * True when an error may be about the file being read: not a stopped worker, a cancel, or a path
 * the main process does not open (the window says that in words).
 */
function aboutTheFile(e: unknown): e is Error {
  return e instanceof Error && e.name !== WORKER_STOPPED && e.message !== 'cancelled' && !e.message.includes(NOT_LOCAL);
}

/**
 * True when the file at `path` is not there now (api.exists). Where that cannot be asked,
 * `known`: what is known otherwise (ffmpeg's words, the media's runtime status 'missing').
 */
async function notThere(path: string, known: boolean): Promise<boolean> {
  try {
    return !(await api.exists(path));
  } catch {
    return known;
  }
}

/**
 * What is wrong with the file at `path` that ffmpeg could not read (`said`: its words): not there,
 * as the main process finds (as `said` tells where that cannot be asked); otherwise what `said`
 * tells (core/readProblem.ts problemOf), a file that is there being at worst unreadable.
 */
async function problemWith(path: string, said: string): Promise<ReadProblem> {
  const p = problemOf(said);
  if (await notThere(path, p === 'notFound')) return 'notFound';
  return p === 'notFound' ? 'unreadable' : p;
}

/**
 * What the app already found wrong with reading the sound of `m`, a file that is there (`rt`: its
 * runtime): its beat search could not read it (beatError), or its preview could not be made from it
 * (status 'error', unless that was about the file being written), as core/readProblem.ts sorts what
 * ffmpeg said then. Null when nothing is known, only that it was not there (it is now), or that
 * ffmpeg itself could not be started (nothing about the file). It may be old, or not about a read
 * at all: soundFailure reads such a file first and names it only as that read finds it.
 */
function knownProblem(m: MediaAsset, rt: MediaRuntime | undefined): ReadProblem | null {
  const said = rt?.beatError?.path === m.path ? rt.beatError.reason : rt?.status === 'error' && rt.error && writeProblemOf(rt.error) === null ? rt.error : null;
  if (!said || /\bspawn\b/i.test(said)) return null;
  const problem = problemOf(said);
  return problem === 'notFound' ? null : problem;
}

/** Seconds of sound a failed export reads from each of its sound files to find the one that does not decode, and how long it waits for one (ms). */
const SOUND_TEST_SECONDS = 0.5;
const SOUND_TEST_MS = 10000;

/**
 * What a short read of the sound of the file at `path` finds now (main/media.ts readPcm, from `at`
 * seconds into it, where the mix starts reading it): 'reads', what is wrong with it, or 'unknown'
 * when the read tells nothing about the file (ffmpeg could not be started, no answer in time).
 */
async function soundRead(path: string, at: number): Promise<ReadProblem | 'reads' | 'unknown'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const late = new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), SOUND_TEST_MS)));
    const read = api.readPcm(path, Math.max(0, at), SOUND_TEST_SECONDS).then(
      () => null,
      (e: unknown) => withoutIpcPrefix(e instanceof Error ? e.message : String(e)),
    );
    const said = await Promise.race([read, late]);
    if (said === null) return 'reads';
    if (said === undefined || /\bspawn\b|No handler registered/i.test(said) || said.includes(NOT_LOCAL)) return 'unknown';
    return await problemWith(path, said);
  } catch {
    // The call is not there (a window without it): nothing is known.
    return 'unknown';
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The sound file an encoder's failure (`message`) is about, with why; null for any other failure.
 * That is a file of `audio` ffmpeg names ("Error opening input file …", also while the sound of a
 * clip on a speed curve is laid out), or else one that is not there: ffmpeg opens them all before
 * the first frame, and its words may not have come in full. When ffmpeg found no sound to take in
 * one of them ("[1:a] … matches no streams": a file put in place of the music that has none), it
 * names only its input: the file that has no sound now (api.probe) is the one. A file that is there
 * but does not decode (music overwritten with other bytes: ffmpeg says only "Error setting option
 * time_base to value 1/0"), it does not name at all (AP-beat#2, round 2e): the first whose sound
 * does not read now (soundRead), those the app already failed to read (knownProblem) read first;
 * only when the encoder said it (`byEncoder`: a picture's or the GPU's failure is about no sound
 * file, nor is an encoder that could not be started). Asked only once an export has failed. A path
 * the main process does not open is left to the window, which says so in words.
 */
async function soundFailure(message: string, audio: AudioSegment[], media: MediaAsset[], runtime: Record<string, MediaRuntime>, byEncoder: boolean): Promise<ReadFailure | null> {
  if (message.includes(NOT_LOCAL)) return null;
  const paths = [...new Set(audio.map((seg) => seg.path).filter((p) => !!p))];
  const mediaOf = (path: string) => media.find((m) => m.path === path);
  const nameOf = (path: string) => mediaOf(path)?.name ?? path.split(/[\\/]/).pop() ?? path;
  const said = message.replace(/\\/g, '/').toLowerCase();
  const named = paths.find((p) => said.includes(p.replace(/\\/g, '/').toLowerCase()));
  if (named) return { what: 'sound', name: nameOf(named), problem: await problemWith(named, message) };
  for (const p of paths) {
    const m = mediaOf(p);
    if (await notThere(p, !!m && runtime[m.id]?.status === 'missing')) return { what: 'sound', name: nameOf(p), problem: 'notFound' };
  }
  if (problemOf(message) === 'noSound') {
    for (const p of paths) {
      const probe = await api.probe(p).catch(() => null);
      if (probe?.hasAudio === false) return { what: 'sound', name: nameOf(p), problem: 'noSound' };
    }
  }
  if (!byEncoder || /\bspawn\b/i.test(message)) return null;
  // What the app knew of a file counts only when its read now tells nothing (ffmpeg not started, no answer): an old
  // failure (the file put right since, or locked for a while) or one about no read (its preview's encoder) never names
  // a file that reads, nor hides the one that does not (round 2e review). One read per file at most.
  const known = new Map<string, ReadProblem>();
  for (const p of paths) {
    const m = mediaOf(p);
    const problem = m ? knownProblem(m, runtime[m.id]) : null;
    if (problem) known.set(p, problem);
  }
  for (const p of [...known.keys(), ...paths.filter((x) => !known.has(x))]) {
    const read = await soundRead(p, audio.find((seg) => seg.path === p)!.sourceIn);
    const problem = read === 'reads' ? null : read === 'unknown' ? known.get(p) : read;
    if (problem) return { what: 'sound', name: nameOf(p), problem };
  }
  return null;
}

function maxScale(clip: Clip): number {
  let s = Math.abs(clip.transform.scale);
  for (const k of clip.keyframes.scale ?? []) s = Math.max(s, Math.abs(k.v));
  return s * 1.25;
}

/** Colour matrix of a source: its tag when present, otherwise the HD/SD convention. */
export function yuvMatrix(m: MediaAsset): YuvMatrix {
  const cs = m.colorSpace ?? '';
  if (cs === 'bt709') return 'bt709';
  if (cs.startsWith('bt2020')) return 'bt2020';
  if (cs === 'bt470bg' || cs === 'smpte170m' || cs === 'fcc') return 'bt601';
  return m.height >= 720 ? 'bt709' : 'bt601';
}

interface DecoderState {
  id: string;
  index: number;
  frame: Uint8Array | null;
  /** Read already requested for the following frame. */
  next: Promise<Uint8Array | null> | null;
  width: number;
  height: number;
  alpha: boolean;
  matrix: YuvMatrix;
  ended: boolean;
  until: number;
}

class ExportProvider implements SourceProvider {
  private decoders = new Map<string, DecoderState>();
  private frames = new Map<string, TexSource>();
  private images = new Map<string, HTMLImageElement>();
  private tracks = new Map<string, Track>();
  /** Video codec of each transparent media: it picks the decoder that keeps the alpha plane. */
  private codecs = new Map<string, Promise<string | undefined>>();
  /** Set by dispose: a decoder that opens afterwards (a cancelled prepare going on) closes at once. */
  private disposed = false;
  /** Media whose file was not found where a frame needed its picture (left out, as 0.4.1 left it out): their names. */
  private notFound = new Map<string, string>();
  /** Images whose file is not there: named once a frame draws their layer. */
  private lostImages = new Set<string>();
  /** Images whose file is there but could not be read (damaged): named once a frame draws their layer. */
  private badImages = new Set<string>();
  /** Images that could not be read where a frame needed their picture (left out, as 0.4.1 left them out): their names. */
  private notRead = new Map<string, string>();

  constructor(
    private readonly project: Project,
    private readonly media: Map<string, MediaAsset>,
    private readonly runtime: Record<string, MediaRuntime>,
    private readonly fps: number,
    private readonly scale: number,
    private readonly load?: LoadSpec,
  ) {
    for (const tr of project.tracks) for (const c of tr.clips) this.tracks.set(c.id, tr);
  }

  async preloadImages(): Promise<void> {
    const ids = new Set<string>();
    for (const tr of this.project.tracks) for (const c of tr.clips) if (c.type === 'image' && c.mediaId) ids.add(c.mediaId);
    await Promise.all(
      [...ids].map(async (id) => {
        const m = this.media.get(id);
        if (!m) return;
        const img = new Image();
        img.crossOrigin = 'anonymous';
        // Image proxies exist only for formats Chromium cannot decode.
        img.src = mediaUrl(previewPath(m, this.runtime[id], false));
        try {
          await img.decode();
          this.images.set(id, img);
        } catch {
          // The layer is skipped, as 0.4.1 skipped it, and the file named under the result once a frame draws the
          // layer: as not found, or as one that is there but cannot be read (a damaged picture).
          if (emptySlot(m)) return;
          if (await notThere(m.path, this.runtime[id]?.status === 'missing')) this.lostImages.add(id);
          else this.badImages.add(id);
        }
      }),
    );
  }

  /** The names of the files not found whose pictures were left out, each once. */
  missingFiles(): string[] {
    return [...new Set(this.notFound.values())];
  }

  /** The names of the pictures that are there but could not be read, left out, each once. */
  unreadableFiles(): string[] {
    return [...new Set(this.notRead.values())];
  }

  /** Leaves the picture of `m` out of the export: its file is not there (named under the result). */
  private leaveOut(m: MediaAsset): void {
    if (this.notFound.has(m.id)) return;
    this.notFound.set(m.id, m.name);
    console.warn(`Kadro: ${m.path} was not found: its picture is left out of the export`);
  }

  /** Leaves the picture of image `m` out of the export: its file is there but could not be read (named under the result). */
  private leaveOutUnread(m: MediaAsset): void {
    if (this.notRead.has(m.id)) return;
    this.notRead.set(m.id, m.name);
    console.warn(`Kadro: ${m.path} could not be read: its picture is left out of the export`);
  }

  private async open(plan: LayerPlan, m: MediaAsset): Promise<DecoderState> {
    const clip = plan.clip;
    const { width: W, height: H } = this.project.settings;
    const fit = Math.min(W / m.width, H / m.height);
    const k = Math.min(1, fit * this.scale * Math.max(1, maxScale(clip)));
    const width = Math.max(2, Math.round((m.width * k) / 2) * 2);
    const height = Math.max(2, Math.round((m.height * k) / 2) * 2);
    const track = this.tracks.get(clip.id)!;
    const extra = tailLength(this.project, track, clip);
    // Exports of a range may begin in the middle of a clip: seek there instead of decoding from its start.
    const first = Math.max(0, Math.round(plan.localTime * this.fps));
    const skip = first / this.fps;
    const codec = m.hasAlpha ? await this.codecOf(m) : undefined;
    const id = await mediaWorker.decoderOpen({
      path: m.path,
      sourceIn: sourceTimeAt(clip, skip),
      speed: clip.speed,
      warp: hasCurve(clip) ? warpSegments(clip, skip, clip.duration + extra + 2 / this.fps) : undefined,
      fps: this.fps,
      width,
      height,
      duration: clip.duration + extra - skip,
      format: m.hasAlpha ? 'yuva420p' : 'yuv420p',
      ...(codec ? { codec } : {}),
      ...(this.load ? { load: this.load } : {}),
    });
    if (this.disposed) {
      void mediaWorker.decoderClose(id).catch(() => undefined);
      throw new Error('cancelled');
    }
    const state: DecoderState = {
      id,
      index: first - 1,
      frame: null,
      next: null,
      width,
      height,
      alpha: !!m.hasAlpha,
      matrix: yuvMatrix(m),
      ended: false,
      until: clipEnd(clip) + extra,
    };
    this.decoders.set(clip.id, state);
    return state;
  }

  /** The codec of transparent media `m`, probed once per export (none when the probe fails). */
  private codecOf(m: MediaAsset): Promise<string | undefined> {
    let codec = this.codecs.get(m.id);
    if (!codec) {
      codec = api.probe(m.path).then(
        (p) => p.videoCodec ?? undefined,
        () => undefined,
      );
      this.codecs.set(m.id, codec);
    }
    return codec;
  }

  private async readFrame(dec: DecoderState): Promise<Uint8Array | null> {
    const f = await (dec.next ?? mediaWorker.decoderRead(dec.id));
    // Ask for the following frame right away so it arrives while we render. If nobody reads
    // it (the export ends first), its failure is nobody's business.
    dec.next = f ? mediaWorker.decoderRead(dec.id) : null;
    dec.next?.catch(() => undefined);
    return f;
  }

  private async prepareClip(plan: LayerPlan): Promise<void> {
    const clip = plan.clip;
    if (clip.type !== 'video' || !clip.mediaId) return;
    const m = this.media.get(clip.mediaId);
    // An empty template slot has no file: its placeholder is drawn without a decoder (items.ts).
    if (!m || emptySlot(m)) return;
    // A file not found leaves the layer out, as 0.4.1 did (its decoder gave no frame); the window names it.
    if (this.notFound.has(m.id)) return;
    let dec = this.decoders.get(clip.id);
    if (!dec) {
      // Not there when the project was opened or the file imported, and still not: no decoder is started.
      if (this.runtime[m.id]?.status === 'missing' && (await notThere(m.path, true))) {
        this.leaveOut(m);
        return;
      }
      dec = await this.open(plan, m);
    }
    const target = Math.max(0, Math.round(plan.localTime * this.fps));
    while (dec.index < target && !dec.ended) {
      let f: Uint8Array | null;
      try {
        f = await this.readFrame(dec);
      } catch (e) {
        if (!aboutTheFile(e)) throw decodeError(e, m);
        const said = withoutIpcPrefix(e.message);
        // Gone since it was imported or the project opened (the decoder says so before its first frame):
        // the layer is left out, as 0.4.1 left it out, and the file named under the result.
        if ((await problemWith(m.path, said)) === 'notFound') {
          this.leaveOut(m);
          dec.ended = true;
          break;
        }
        // There but not readable (damaged, no picture in it): the export fails, saying so in short.
        console.warn(`Kadro: could not read the frames of ${m.path}: ${said}`);
        throw new FileFailed({ what: 'frames', name: m.name, problem: 'unreadable' });
      }
      if (!f) {
        dec.ended = true;
        break;
      }
      dec.frame = f;
      dec.index++;
    }
    if (dec.frame) {
      this.frames.set(clip.id, {
        key: `x:${clip.id}`,
        kind: 'yuv',
        data: dec.frame,
        width: dec.width,
        height: dec.height,
        version: dec.index,
        matrix: dec.matrix,
        alpha: dec.alpha,
      });
    }
  }

  /** Brings every visible video layer to the right frame (layers in parallel). */
  async prepare(plans: LayerPlan[]): Promise<void> {
    await Promise.all(plans.map((p) => this.prepareClip(p)));
  }

  source(plan: LayerPlan, m: MediaAsset | undefined): TexSource | null {
    const clip = plan.clip;
    if (clip.type === 'video') return this.frames.get(clip.id) ?? null;
    if (clip.type === 'image' && m) {
      const img = this.images.get(m.id);
      if (!img) {
        if (this.lostImages.has(m.id)) this.leaveOut(m);
        else if (this.badImages.has(m.id)) this.leaveOutUnread(m);
        return null;
      }
      return { key: `i:${m.id}`, kind: 'element', el: img, width: img.naturalWidth, height: img.naturalHeight, version: 1 };
    }
    return null;
  }

  async release(t: number): Promise<void> {
    for (const [clipId, d] of this.decoders) {
      if (t > d.until + 1 / this.fps) {
        this.decoders.delete(clipId);
        this.frames.delete(clipId);
        await mediaWorker.decoderClose(d.id);
      }
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const ids = [...this.decoders.values()].map((d) => d.id);
    this.decoders.clear();
    this.frames.clear();
    await Promise.allSettled(ids.map((id) => mediaWorker.decoderClose(id)));
  }
}

/**
 * `work`, or null as soon as the export is cancelled (looked at every 100 ms).
 * The work itself goes on: a grid it finds is kept, as the background search's would be.
 */
async function unlessCancelled<T>(work: Promise<T>, token: CancelToken): Promise<T | null> {
  let timer: ReturnType<typeof setInterval> | undefined;
  const cancelled = new Promise<null>((resolve) => {
    timer = setInterval(() => {
      if (token.cancelled) resolve(null);
    }, 100);
  });
  try {
    return await Promise.race([work, cancelled]);
  } finally {
    clearInterval(timer);
  }
}

/** True when `b` differs from `a` at most in its media (all that finding a grid changes; immer keeps the rest). */
function onlyMediaChanged(a: Project, b: Project): boolean {
  const x = a as unknown as Record<string, unknown>;
  const y = b as unknown as Record<string, unknown>;
  const keys = Object.keys(x);
  return keys.length === Object.keys(y).length && keys.every((k) => k === 'media' || (k in y && x[k] === y[k]));
}

export async function runExport(
  settings: ExportSettings,
  onProgress: (p: ExportProgress) => void,
  token: CancelToken,
): Promise<ExportOutcome> {
  const hasVideo = !AUDIO_ONLY.includes(settings.format);
  let s = useEditor.getState();
  let beatErrors: ReadIssue[] = [];
  let waited = false;
  // Music that has only just arrived (a slot filled, a relink, an effect just added) may still be
  // analysed: wait for its beat, or the file lacks hits the preview shows.
  if (hasVideo && projectUsesBeat(s.project) && musicWithoutBeats(s.project).length > 0) {
    const errors = await unlessCancelled(
      beatsForExport(() => {
        waited = true;
        onProgress({ phase: 'beats', frame: 0, total: 1, fps: 0, etaSeconds: 0 });
      }),
      token,
    );
    if (errors === null || token.cancelled) return { ok: false, error: 'cancelled' };
    beatErrors = errors;
    // Grids change only `media`. Anything else changed meanwhile (another project opened, a
    // background task's edit) keeps the project the export was asked for, with the grids
    // found for its files meanwhile.
    const now = useEditor.getState();
    if (onlyMediaChanged(s.project, now.project)) s = now;
    else s = { ...s, project: withGridsFrom(s.project, now.project) };
  }
  const project = s.project;
  const media = mediaMap(project);
  const projectEnd = projectDuration(project);
  if (projectEnd <= 0) return { ok: false, error: 'empty' };
  // Text must never be drawn in a fallback font.
  await loadProjectFonts(project);
  const rangeStart = Math.max(0, settings.range?.start ?? 0);
  const rangeEnd = Math.min(projectEnd, settings.range?.end ?? projectEnd);
  const duration = rangeEnd - rangeStart;
  if (duration <= 0) return { ok: false, error: 'empty' };
  const audio = trimAudioPlan(audioPlan(project, media), rangeStart, rangeEnd);
  // The sound files the encoder opens (a GIF has no sound). One that cannot be read fails the export, as
  // in 0.4.1, now in words naming it (soundFailure) instead of ffmpeg's.
  const soundFiles = settings.format === 'gif' ? [] : audio;
  const fps = settings.fps;
  const total = Math.max(1, Math.round(duration * fps));
  const load = currentLoad('export');
  const pace = exportPace();
  // The status leaves "Listening to the music…" while the encoder starts.
  if (waited) onProgress({ phase: 'render', frame: 0, total, fps: 0, etaSeconds: 0 });
  const exportStarted = performance.now();
  let pausedMs = 0;
  const stats: ExportStats = { frames: total, seconds: 0, decode: 0, render: 0, readback: 0, send: 0, finish: 0 };
  const readFormat: ReadbackFormat =
    settings.format !== 'gif' && settings.format !== 'mov-prores' && canReadYuv(settings.width, settings.height) ? 'yuv420p' : 'rgba';

  let jobId = ''; // '' = no encoder job yet
  // Names this export to the encoder worker while its sound is laid out, before there is a job id.
  const cancelKey = `export-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  let starting: Promise<string> | null = null;
  const watch = cancelWatch(token);

  let provider: ExportProvider | null = null;
  let comp: Compositor | null = null;
  const sends: Promise<void>[] = [];
  let sendError: unknown = null;
  // The errors of the encoder's own calls (start, frames, finish): what they say is ffmpeg's or the main process's.
  const fromEncoder = new WeakSet<object>();
  const encoderError = (e: unknown) => {
    if (e instanceof Error) fromEncoder.add(e);
    return e;
  };
  const send = async (data: Uint8Array) => {
    const mark = performance.now();
    sends.push(
      mediaWorker.exportFrame(jobId, data).catch((e) => {
        sendError ??= encoderError(e);
      }),
    );
    if (sends.length > MAX_PENDING_SENDS) await sends.shift();
    stats.send += performance.now() - mark;
    if (sendError) throw sendError;
  };

  try {
    // Inside the try: a start that fails (the sound of a curved clip cannot be read, ffmpeg
    // cannot be started) comes back as a failed export like any other. Cancel ends the wait
    // at once, also while the sound of curved clips is laid out (see the catch).
    starting = mediaWorker.exportStart({
      outPath: settings.outPath,
      format: settings.format,
      width: settings.width,
      height: settings.height,
      fps,
      duration,
      quality: settings.quality,
      bitrate: settings.bitrate,
      audioBitrate: settings.audioBitrate,
      audio,
      pixelFormat: readFormat,
      encoder: settings.encoder ?? 'auto',
      cancelKey,
      ...(load ? { load } : {}),
    }).catch((e: unknown) => {
      throw encoderError(e);
    });
    jobId = await watch.race(starting);
    if (token.cancelled) throw new Error('cancelled');
    if (hasVideo) {
      const scale = settings.height / project.settings.height;
      const canvas = document.createElement('canvas');
      comp = new Compositor(canvas);
      comp.resize(settings.width, settings.height);
      provider = new ExportProvider(project, media, s.runtime, fps, scale, load);
      await watch.race(provider.preloadImages());
      const luts = new Set(project.tracks.flatMap((tr) => tr.clips.flatMap((c) => (c.lut ? [c.lut.path] : []))));
      await watch.race(Promise.all([...luts].map(loadLut)));
      const blur = hasMotionBlur(project);
      let started = performance.now();
      // Readbacks in flight, oldest first. Each is read two frames after it was
      // queued, with its fence queried in between (see Compositor.touchReadback).
      const queue: ReadbackHandle[] = [];
      const drain = async (h: ReadbackHandle) => {
        const mark = performance.now();
        const data = comp!.finishReadback(h);
        stats.readback += performance.now() - mark;
        await send(data);
      };
      for (let k = 0; k < total; k++) {
        if (token.cancelled) throw new Error('cancelled');
        // Paused from the export window: the decoders and the encoder wait on their pipes meanwhile, and the
        // time paused counts neither in the rate nor in the export's time.
        if (token.paused) {
          const from = performance.now();
          const rate = k / Math.max(0.001, (from - started) / 1000);
          const at = { phase: 'render' as const, frame: k, total, fps: rate, etaSeconds: rate > 0 ? (total - k) / rate : 0 };
          onProgress({ ...at, paused: true });
          while (token.paused && !token.cancelled) await sleepMs(PAUSE_POLL_MS);
          if (token.cancelled) throw new Error('cancelled');
          const ms = performance.now() - from;
          started += ms;
          pausedMs += ms;
          onProgress(at);
        }
        // Settings → Performance: at most `pace` frames a second (the same frames, so the same file).
        if (pace > 0) {
          const wait = started + (k * 1000) / pace - performance.now();
          if (wait > 0) await watch.race(sleepMs(wait));
        }
        const t = frameTime(rangeStart, k, fps);
        // Drawn at the export's rate: a hit on the beat starts in full on the first of
        // these frames at or after its project frame (see beatState).
        const plans = resolveScene(project, t, media, 0, fps);
        let mark = performance.now();
        await watch.race(provider.prepare(plans));
        stats.decode += performance.now() - mark;
        mark = performance.now();
        // With motion blur the frame is the mean of up to 32 samples across the shutter.
        const samples = blur ? motionSamples(project, t, media, plans, scale, 32, fps) : null;
        if (samples && samples.length > 1) comp.renderBlurred(samples.map((x) => buildItems(project, x, media, provider!, scale, 'exp:')), project.settings);
        else comp.render(buildItems(project, plans, media, provider, scale, 'exp:'), project.settings);
        // Readback must be queued in the same task as the render.
        queue.push(comp.beginReadback(readFormat));
        stats.render += performance.now() - mark;
        for (const h of queue) comp.touchReadback(h);
        if (queue.length > 2) await watch.race(drain(queue.shift()!));
        await watch.race(provider.release(t));
        if (k % 3 === 0 || k === total - 1) {
          const elapsed = (performance.now() - started) / 1000;
          const rate = (k + 1) / Math.max(0.001, elapsed);
          onProgress({ phase: 'render', frame: k + 1, total, fps: rate, etaSeconds: (total - k - 1) / rate });
        }
      }
      while (queue.length) await watch.race(drain(queue.shift()!));
      await watch.race(Promise.all(sends));
      if (sendError) throw sendError;
    }
    onProgress({ phase: 'finish', frame: total, total, fps: 0, etaSeconds: 0 });
    if (token.cancelled) throw new Error('cancelled');
    const mark = performance.now();
    const result = await watch.race(
      mediaWorker.exportFinish(jobId).catch((e: unknown) => {
        throw encoderError(e);
      }),
    );
    stats.finish = performance.now() - mark;
    stats.seconds = (performance.now() - exportStarted - pausedMs) / 1000;
    if (!result.ok && result.error !== 'cancelled') {
      const said = withoutIpcPrefix(result.error ?? '');
      // The export's file could not be written (an audio-only export learns it here): said in words naming it.
      const output = writeFailure(said, settings.outPath);
      if (output) return { ...encoderFailed(output, said), stats };
      // ffmpeg could not open one of the sound files: said in words naming it.
      const failure = await soundFailure(result.error ?? '', soundFiles, project.media, s.runtime, true);
      if (failure) {
        console.warn(`Kadro: the export could not read the sound of ${failure.name}: ${result.error}`);
        return { ok: false, error: failureText(failure), failure, stats };
      }
      // Anything else: under a head in words, with ffmpeg's last words.
      return { ...encoderFailed(encoderSaid(said), said), stats };
    }
    const missing = provider?.missingFiles() ?? [];
    const unreadable = provider?.unreadableFiles() ?? [];
    return { ...result, stats, ...(beatErrors.length ? { beatErrors } : {}), ...(missing.length ? { missing } : {}), ...(unreadable.length ? { unreadable } : {}) };
  } catch (e) {
    // The encoder goes first: a frame it no longer reads would keep its send waiting for ever.
    // A failing clean-up must not hide the real error, nor keep the export from ending.
    const bound = token.cancelled ? CANCEL_CLEANUP_MS : CLEANUP_MS;
    if (jobId) await within(mediaWorker.exportCancel(jobId), bound);
    else if (starting && token.cancelled) {
      // Cancelled while the sound was laid out: that stops, and a job that starts anyway goes too.
      void mediaWorker.exportCancel(cancelKey).catch(() => undefined);
      starting.then((id) => mediaWorker.exportCancel(id)).catch(() => undefined);
    }
    await within(Promise.allSettled(sends), bound);
    const msg = e instanceof Error ? e.message : String(e);
    if (token.cancelled) return { ok: false, error: 'cancelled' };
    if (e instanceof FileFailed) return { ok: false, error: e.message, failure: e.failure };
    // What the encoder said (not a stopped worker, a cancel or a path the main process does not open: aboutTheFile).
    const said = e instanceof Error && fromEncoder.has(e) && aboutTheFile(e) ? withoutIpcPrefix(msg) : null;
    // The export's file could not be written: said in words naming it.
    const output = said === null ? null : writeFailure(said, settings.outPath);
    if (output) return encoderFailed(output, msg);
    // The encoder (or the layout of the sound before it) could not open one of the sound files: said in words naming it.
    const failure = aboutTheFile(e) ? await soundFailure(msg, soundFiles, project.media, s.runtime, said !== null) : null;
    if (failure) {
      console.warn(`Kadro: the export could not read the sound of ${failure.name}: ${withoutIpcPrefix(msg)}`);
      return { ok: false, error: failureText(failure), failure };
    }
    // Anything else the encoder said, but a code of the main process (errorText says it in words): under a head
    // in words, with ffmpeg's last words.
    if (said !== null && !said.includes('KADRO_')) return encoderFailed(encoderSaid(said), msg);
    return { ok: false, error: errorText(msg) };
  } finally {
    watch.stop();
    if (provider) await within(provider.dispose(), token.cancelled ? CANCEL_CLEANUP_MS : CLEANUP_MS);
    comp?.dispose();
  }
}
