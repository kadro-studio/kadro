// Paths of media files that come from the renderer, and so from project files, templates and the
// command line, before ffmpeg or ffprobe opens them. ffmpeg opens far more than files: a name such
// as http://…, concat:…, subfile,…, data:… or pipe:… makes it fetch, join or read something else,
// so a hand-made project could make Kadro contact a server as soon as it is opened. Only absolute
// paths of this computer are opened: a drive path (C:\…) or a network share (\\server\share\…),
// where many users keep their media. Device paths (\\.\…, \\?\…), relative and rooted paths are
// refused as well.

/**
 * The message of the error a refused path gives. The renderer shows a translated text for it
 * (store/media.ts errText, and the export window): keep the same text there.
 */
export const NOT_LOCAL = 'KADRO_NOT_LOCAL_FILE';

/** True for an absolute path of a file on this computer or on a network share. */
export function isLocalPath(p: unknown, platform: NodeJS.Platform = process.platform): p is string {
  if (typeof p !== 'string' || p.length === 0 || p.includes('\0')) return false;
  if (platform !== 'win32') return p.startsWith('/');
  // C:\… or C:/…
  if (/^[a-zA-Z]:[\\/]/.test(p)) return true;
  // \\server\share\… (or with forward slashes); a server name of dots or question marks is a device path.
  return /^[\\/]{2}(?![.?]+[\\/])[^\\/]+[\\/][^\\/]+/.test(p);
}

/** The path itself when ffmpeg may open it; throws NOT_LOCAL otherwise (before anything is started or written). */
export function localInput(p: unknown): string {
  if (!isLocalPath(p)) throw new Error(NOT_LOCAL);
  return p;
}
