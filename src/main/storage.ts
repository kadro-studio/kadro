// Disk usage of the app's own data folders and clearing them on request.
import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import type { StorageInfo, StorageKind } from '../shared/api';

const CACHE = 'media-cache';
const FOLDERS = { library: 'library', models: 'models' } as const;

// The media cache holds three kinds of files, told apart by the names main/media.ts
// and workPath give them. Saved projects point to processed results by absolute
// path and nothing makes those again, so anything not recognised counts as one.
/** Thumbnails, filmstrips, waveforms and proxies (cache root; a transparent video's is a WebM): made again when needed. */
const REBUILT = /^[0-9a-f]{20}\.(thumb\.jpg|strip\d+\.jpg|peaks|proxy\.(png|mp4|m4a|webm))$/;
/** Cache root: every `${out}.part…` file, the vid.stab transforms and the reverse join list. */
const TEMP_ROOT = /^[0-9a-f]{20}\..*(\.part\d*\.\w+|\.trf|\.txt)$/;
/** work/: the sound mix rendered for automatic subtitles, never imported. */
const TEMP_WORK = /^[0-9a-z]+-mix\.wav$/;
/** A temporary file younger than this may still be written by a running job (or another copy of the app). */
const TEMP_AGE_MS = 24 * 3600 * 1000;
/** Files deleted at once by a clear: one after another, thousands of them took seconds. */
const UNLINK_AT_ONCE = 64;

export type CacheFileKind = 'rebuilt' | 'temp' | 'processed';

/** What a file in the media cache is, by its path relative to the cache joined with '/'. */
export function cacheFileKind(rel: string): CacheFileKind {
  const slash = rel.indexOf('/');
  if (slash < 0) return REBUILT.test(rel) ? 'rebuilt' : TEMP_ROOT.test(rel) ? 'temp' : 'processed';
  if (rel.slice(0, slash) === 'work' && TEMP_WORK.test(rel.slice(slash + 1))) return 'temp';
  return 'processed';
}

interface FileEntry {
  abs: string;
  /** Path relative to the folder listed, joined with '/'. */
  rel: string;
  size: number;
  mtimeMs: number;
}

/** Every file under `dir`, without following symbolic links; what cannot be read is skipped. */
async function listFiles(dir: string, rel = '', out: FileEntry[] = []): Promise<FileEntry[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const abs = path.join(dir, e.name);
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) await listFiles(abs, r, out);
    else {
      const st = await fs.promises.lstat(abs).catch(() => null);
      if (st) out.push({ abs, rel: r, size: st.size, mtimeMs: st.mtimeMs });
    }
  }
  return out;
}

async function folderSize(dir: string): Promise<number> {
  let total = 0;
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += await folderSize(p);
    else total += (await fs.promises.stat(p).catch(() => ({ size: 0 }))).size;
  }
  return total;
}

export async function storageInfo(): Promise<StorageInfo> {
  const root = app.getPath('userData');
  const [files, library, models] = await Promise.all([
    listFiles(path.join(root, CACHE)),
    folderSize(path.join(root, FOLDERS.library)),
    folderSize(path.join(root, FOLDERS.models)),
  ]);
  // Together the two make up the whole media cache.
  let cache = 0;
  let processed = 0;
  for (const f of files) {
    if (cacheFileKind(f.rel) === 'processed') processed += f.size;
    else cache += f.size;
  }
  return { root, cache, processed, library, models };
}

/**
 * Deletes a temporary file of the work folder as soon as it has been read (the sound mix of
 * automatic subtitles), so it does not wait a day for Clear cache. Only a file directly in
 * media-cache/work whose name marks it as temporary (TEMP_WORK): any other path is left alone.
 * A file already gone, or still in use, is no error.
 */
export async function removeWorkFile(file: string): Promise<void> {
  if (typeof file !== 'string' || !file) return;
  const dir = path.join(app.getPath('userData'), CACHE, 'work');
  const abs = path.resolve(file);
  if (path.relative(dir, abs) !== path.basename(abs) || !TEMP_WORK.test(path.basename(abs))) return;
  await fs.promises.unlink(abs).catch(() => undefined);
}

/**
 * Clears one kind of the app's files, never anything outside its media cache,
 * library and models folders. 'cache' deletes what is made again when needed
 * (and temporary files a day old), 'processed' the copies and recordings that
 * projects use; neither removes a folder. 'library' and 'models' are emptied.
 */
export async function clearStorage(kind: StorageKind): Promise<void> {
  const root = app.getPath('userData');
  if (kind === 'cache' || kind === 'processed') {
    const now = Date.now();
    const drop = (await listFiles(path.join(root, CACHE))).filter((f) => {
      const k = cacheFileKind(f.rel);
      return kind === 'processed' ? k === 'processed' : k === 'rebuilt' || (k === 'temp' && now - f.mtimeMs > TEMP_AGE_MS);
    });
    for (let i = 0; i < drop.length; i += UNLINK_AT_ONCE) {
      // A file in use (on Windows) stays; the rest is still cleared.
      await Promise.all(drop.slice(i, i + UNLINK_AT_ONCE).map((f) => fs.promises.unlink(f.abs).catch(() => undefined)));
    }
    return;
  }
  if (kind !== 'library' && kind !== 'models') throw new Error('unknown folder');
  const dir = path.join(root, FOLDERS[kind]);
  await fs.promises.rm(dir, { recursive: true, force: true });
  await fs.promises.mkdir(dir, { recursive: true });
}
