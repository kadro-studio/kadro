// Matroska and WebM files written live (Chromium's MediaRecorder: Kadro's voice-over, a browser recording; a stream
// saved as it came; an OBS recording cut short): the header has no duration and the file no index (Cues), so
// ffprobe gives no length and the preview cannot seek in it. Kadro edits an indexed copy of such a file instead
// (main/media.ts indexedMedia), made on import, relink, a template slot filled and the opening of a project.
import type { MediaProbe } from './api';

/** True for the probe of a Matroska/WebM file without a duration that is not a still picture. */
export function needsIndexedCopy(info: Pick<MediaProbe, 'container' | 'duration' | 'kind'>): boolean {
  return /matroska|webm/i.test(info.container ?? '') && !(info.duration > 0) && info.kind !== 'image';
}

/** The codecs the WebM muxer takes: a .webm file of these only gets a .webm copy (else .mkv). */
export const WEBM_CODECS: ReadonlySet<string> = new Set(['vp8', 'vp9', 'av1', 'opus', 'vorbis']);
