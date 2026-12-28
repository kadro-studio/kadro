// A private copy of the bundled ffmpeg, written anew into the system's temp folder for the one step that may need it
// (media.ts neuralCopy). One program file was seen to fail the same way for hours while new files with the same bytes
// worked; the cause is not known. Each copy lies in a new folder of its own, so two jobs never share one, and it is kept
// outside the app's data folder, so it is never counted as a cache file.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ffmpegPath } from './ffmpeg';

/** Names of the copies' folders in the temp folder; the number is the process that made it (render.ts sweepTemps). */
export const FFMPEG_COPY_FOLDER = /^kadro-([1-9]\d*)-ffmpeg-[0-9A-Za-z]{6}$/;

/** A file's bytes, a megabyte at a time; nothing is opened before the first is asked for. */
async function* pieces(file: string): AsyncGenerator<Buffer> {
  yield* fs.createReadStream(file, { highWaterMark: 1 << 20 });
}

/**
 * Deletes the folder of a copy. The program may still be held for a moment after its process has ended (by Windows, by
 * an antivirus), so this tries for up to about two seconds. Never throws: what cannot be deleted then stays for
 * sweepTemps at a later start of the app.
 */
async function removeFolder(dir: string): Promise<void> {
  await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }).catch(() => undefined);
}

/**
 * Writes a new copy of the ffmpeg the app runs and gives its path, or null when it could not be written (no space, a
 * folder that cannot be written to) or `signal` was aborted meanwhile; nothing is left then. The caller deletes the
 * copy (removeFfmpegCopy). It is written piece by piece: about 80 MB, and Cancel must not wait for all of it.
 */
export async function writeFfmpegCopy(signal?: AbortSignal): Promise<string | null> {
  const source = ffmpegPath();
  let dir: string | null = null;
  try {
    dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), `kadro-${process.pid}-ffmpeg-`));
    const program = path.join(dir, path.basename(source));
    await fs.promises.writeFile(program, pieces(source), { flag: 'wx', mode: 0o755, signal });
    return program;
  } catch {
    if (dir) await removeFolder(dir);
    return null;
  }
}

/** Deletes a copy writeFfmpegCopy made, with its folder; never throws (removeFolder). */
export const removeFfmpegCopy = (program: string): Promise<void> => removeFolder(path.dirname(program));
