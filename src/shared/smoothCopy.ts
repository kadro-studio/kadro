// Smooth slow-motion copies (main/media.ts slowMotion): what their cache name records. Read by the main
// process (Reverse and Stabilize of a smoothed clip) and by the renderer (the limits of edits:
// core/edit.ts usableDuration), so both count such a copy the same way.

/** `<cache key>.slow<from ms>_<length ms>_<k><mode>.mp4`: the length of the source range it holds and k. */
const SMOOTH_COPY = /[\\/][0-9a-f]+\.slow\d+_(\d+)_([2-8])(?:flow|blend)\.mp4$/i;

/**
 * The length a smooth copy stands for, in its own seconds: k × the range its name records. The range is
 * named to the millisecond: half a millisecond more keeps a clip that plays all of it whole. null for
 * any other file.
 */
export function smoothCopySpan(path: string): number | null {
  const tag = SMOOTH_COPY.exec(path);
  return tag ? (Number(tag[2]) * (Number(tag[1]) + 0.5)) / 1000 : null;
}

/**
 * How much of a file a clip that plays it as a smooth copy may use, in the file's seconds. A smooth copy
 * is shorter than k × its range: the frame interpolation stops short of the range's last frame (23.767 s
 * instead of 24 s for 6 s at k 4), and a source whose sound runs on past its picture has no frame there
 * to begin with. The missing tail holds the copy's last frame, as the end of any file does in the preview
 * and the export. Any other file, a copy as long as its range or longer, and a file of unknown length (0):
 * its duration.
 */
export function usableLength(path: string, duration: number): number {
  const span = duration > 0 ? smoothCopySpan(path) : null;
  return span !== null && span > duration ? span : duration;
}
