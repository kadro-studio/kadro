import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import type { HwEncoder, LoadPriority } from '../shared/api';
import { applyPriority } from './load';

/** Binaries inside app.asar cannot be executed; electron-builder unpacks them next to it. */
function unpacked(p: string): string {
  return p.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
}

function resolveBinary(envVar: string, load: () => string | null | undefined, fallback: string): string {
  const fromEnv = process.env[envVar];
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  try {
    const p = load();
    if (p) {
      const fixed = unpacked(p);
      if (fs.existsSync(fixed)) return fixed;
    }
  } catch {
    // package missing: fall back to PATH
  }
  return fallback;
}

let ffmpegBin: string | null = null;
let ffprobeBin: string | null = null;

export function ffmpegPath(): string {
  if (!ffmpegBin) {
    ffmpegBin = resolveBinary('VR_FFMPEG', () => require('ffmpeg-static') as string, 'ffmpeg');
  }
  return ffmpegBin;
}

export function ffprobePath(): string {
  if (!ffprobeBin) {
    ffprobeBin = resolveBinary('VR_FFPROBE', () => (require('ffprobe-static') as { path: string }).path, 'ffprobe');
  }
  return ffprobeBin;
}

export interface RunResult {
  code: number | null;
  stdout: Buffer;
  stderr: string;
}

export interface RunOptions {
  onStdout?: (chunk: Buffer) => void;
  onStderr?: (text: string) => void;
  /** Keep stdout chunks in the result (default true unless onStdout given). */
  collectStdout?: boolean;
  /** Working directory (lets filter arguments use bare file names). */
  cwd?: string;
  /**
   * Stops the process when aborted: it is killed and the result comes with code null.
   * Already aborted: rejects with 'Cancelled' and starts nothing.
   */
  signal?: AbortSignal;
  /** Lowered right after the start (Settings → Performance); absent or 'normal' = no call. */
  priority?: LoadPriority;
}

/** Runs a process to completion and collects its output. */
export function run(bin: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new Error('Cancelled'));
      return;
    }
    let child: ChildProcess;
    try {
      child = spawn(bin, args, { windowsHide: true, cwd: opts.cwd });
      applyPriority(child, opts.priority);
    } catch (e) {
      reject(e);
      return;
    }
    const stop = () => child.kill();
    opts.signal?.addEventListener('abort', stop, { once: true });
    const unhook = () => opts.signal?.removeEventListener('abort', stop);
    const collect = opts.collectStdout ?? !opts.onStdout;
    const out: Buffer[] = [];
    let err = '';
    child.stdout?.on('data', (c: Buffer) => {
      if (collect) out.push(c);
      opts.onStdout?.(c);
    });
    child.stderr?.on('data', (c: Buffer) => {
      const s = c.toString();
      err += s;
      if (err.length > 64_000) err = err.slice(-32_000);
      opts.onStderr?.(s);
    });
    child.on('error', (e) => {
      unhook();
      reject(e);
    });
    child.on('close', (code) => {
      unhook();
      resolve({ code, stdout: Buffer.concat(out), stderr: err });
    });
  });
}

/** Last meaningful lines of an ffmpeg log, for error messages. */
export function tailLog(stderr: string, lines = 6): string {
  return stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-lines)
    .join('\n');
}

const HW_TEST_CODEC: Record<HwEncoder, string> = { nvenc: 'h264_nvenc', qsv: 'h264_qsv', amf: 'h264_amf' };
/**
 * How long one test run may take, in ms. A test takes under a second, but one was seen to hang in the
 * graphics driver for 25 minutes, and every export waits for the answer.
 */
let hwTestLimit = 15_000;
/** Tests of one encoder that may hit the limit before it counts as not available until the app restarts. */
const HW_TEST_HITS = 3;

/** What is known of each GPU encoder: its answer once a test gave one, the test under way, the tests that hit the limit. */
const hwTests: Record<HwEncoder, { works?: boolean; running?: Promise<boolean>; hits: number }> = {
  nvenc: { hits: 0 },
  qsv: { hits: 0 },
  amf: { hits: 0 },
};

/** For the checks only: another limit than 15 s. */
export function setHwTestLimit(ms: number): void {
  hwTestLimit = ms;
}

/**
 * One test run: whether the encoder works, or null when the run hit the limit. It is killed then, and nobody
 * waits for its end: a process stuck in a driver may outlive the kill, and a child of it may hold its pipes open.
 */
async function hwTestRun(codec: string): Promise<boolean | null> {
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      resolve(null);
      stop.abort();
    }, hwTestLimit);
  });
  const test = async (): Promise<boolean> => {
    try {
      const r = await run(ffmpegPath(), [
        '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'color=black:s=256x256:d=0.1',
        '-c:v', codec, '-f', 'null', '-',
      ], { signal: stop.signal });
      return r.code === 0;
    } catch {
      return false;
    }
  };
  try {
    return await Promise.race([test(), limit]);
  } finally {
    clearTimeout(timer);
  }
}

/** Whether one GPU encoder works. An answer is kept; a test that hit the limit is run again at the next call. */
function hwWorks(name: HwEncoder): Promise<boolean> {
  const known = hwTests[name];
  if (known.works !== undefined) return Promise.resolve(known.works);
  known.running ??= hwTestRun(HW_TEST_CODEC[name]).then((works) => {
    known.running = undefined;
    if (works !== null) known.works = works;
    else if (++known.hits >= HW_TEST_HITS) known.works = false;
    return works === true;
  });
  return known.running;
}

/** GPU encoders that work here. ffmpeg lists them even without the hardware, so each is test-run. */
export function hwEncoders(): Promise<HwEncoder[]> {
  const names = Object.keys(HW_TEST_CODEC) as HwEncoder[];
  return Promise.all(names.map(hwWorks)).then((works) => names.filter((_, i) => works[i]));
}

export async function ffmpegVersion(): Promise<string> {
  try {
    const r = await run(ffmpegPath(), ['-hide_banner', '-version']);
    return r.stdout.toString().split(/\r?\n/)[0] ?? 'unknown';
  } catch {
    return 'not found';
  }
}
