// AI features built on the worker: automatic subtitles and background removal.
import { api } from '../api';
import { loadField } from '../store/perf';
import { mediaUrl } from '../../shared/api';
import { clipEnd, defaultTextStyle, findClip, makeClip, makeTrack, mediaMap, nextTrackName, projectDuration } from '../core/project';
import { clipHasAudio } from '../core/scene';
import { hasCurve, localAtSource } from '../core/speed';
import { TEXT_PRESETS } from '../core/textPresets';
import { decoderBreak } from '../core/readProblem';
import { formatTimecode } from '../core/time';
import type { Clip } from '../core/types';
import { mediaWorker } from '../engine/mediaWorker';
import { runExport } from '../engine/exporter';
import { t } from '../i18n';
import { edit, select, useEditor } from '../store/editor';
import { importFiles } from '../store/media';
import { grabFrozenFrame, placeFrozenFrame, type PictureEdges } from '../store/actions';
import { asTool, toolFailText } from '../store/readFail';
import { clipLabel } from '../core/clipNames';
import { swapClipMedia } from '../core/mediaswap';
import { captionOffset, isTallFrame } from '../store/safezones';
import { captionLines, fitLines, MAX_LINE, MAX_LINE_TALL, wrapCaption } from './captions';
import { matte, transcribe } from './client';
import { loadSystemLanguages, resolveAsrLanguage } from './languages';
import { ASR_SAMPLE_RATE, MATTE_MODEL, type AiProgress, type AsrChunk } from './protocol';

export interface CancelFlag {
  cancelled: boolean;
}

/** Shortest time a caption stays on screen, and between the starts of two captions (seconds). */
const MIN_CAPTION = 0.6;

/** Units in a subtitle line of a project of this size. */
const lineLimit = (s: { width: number; height: number }) => (isTallFrame(s.width, s.height) ? MAX_LINE_TALL : MAX_LINE);

/**
 * Adds subtitle text clips on a new top video track as one undo step. A caption lasts at least MIN_CAPTION.
 * `onTime` (automatic subtitles): each caption starts when its words do (MIN_CAPTION after the one before it at
 * the earliest) and is never moved later because the one before it runs long: that one ends where this one
 * starts. Otherwise (an imported file), and for a segment that starts before the one before it (out of order),
 * a caption waits until the one before it ends, as before.
 * In a tall frame (9:16 or narrower) the lines are shorter and the block stands above the part the platforms cover;
 * a file's cues, times and own line breaks stay as they are.
 */
export function placeSubtitles(chunks: AsrChunk[], offset: number, speed: number, wrap = true, onTime = false): number {
  const p = useEditor.getState().project;
  const { width, height } = p.settings;
  const k = Math.min(width, height) / 1080;
  const preset = TEXT_PRESETS.find((x) => x.id === 'caption')!;
  const style = { ...defaultTextStyle(), ...preset.style };
  style.fontSize = Math.round(style.fontSize * k);
  style.backgroundPadding = Math.round(style.backgroundPadding * k);
  const tall = isTallFrame(width, height);
  const max = lineLimit(p.settings);
  const clips: Clip[] = [];
  let lastEnd = 0;
  for (const c of chunks) {
    const prev = clips[clips.length - 1];
    const own = offset + c.start / speed;
    const start = onTime && prev && own >= prev.start ? Math.max(prev.start + MIN_CAPTION, own) : Math.max(lastEnd, own);
    const end = Math.max(start + MIN_CAPTION, offset + c.end / speed);
    if (prev && lastEnd > start) prev.duration = start - prev.start;
    const content = wrap
      ? wrapCaption(c.text, max)
      : tall
        ? c.text.split('\n').flatMap((l) => fitLines(l, max)).join('\n')
        : c.text;
    const clip = makeClip('text', { name: content.split('\n')[0], start, duration: end - start, text: { ...style, content } });
    clip.transform.y = tall ? captionOffset(style, content.split('\n').length, height) : Math.round(preset.y * height);
    clips.push(clip);
    lastEnd = end;
  }
  if (clips.length === 0) return 0;
  edit((d) => {
    const track = makeTrack('video', nextTrackName(d, 'video'));
    track.name = t('ai.subsTrack');
    track.clips = clips;
    const lastVideo = d.tracks.map((tr) => tr.kind).lastIndexOf('video');
    d.tracks.splice(lastVideo + 1, 0, track);
  });
  select(clips.map((c) => c.id));
  return clips.length;
}

/**
 * Transcribes the selected clip (or the whole project mix) and adds subtitles.
 * Returns the number of captions added.
 */
export async function autoSubtitles(
  opts: { model: string; language: string | null; clipId: string | null },
  onProgress: (p: AiProgress) => void,
): Promise<number> {
  const p = useEditor.getState().project;
  const media = mediaMap(p);
  let audio: Float32Array;
  let offset = 0;
  let speed = 1;
  let curved: Clip | null = null;
  const found = opts.clipId ? findClip(p, opts.clipId) : null;
  if (found && clipHasAudio(found.clip, media) && found.clip.mediaId) {
    const m = media.get(found.clip.mediaId)!;
    // A sound that cannot be read: the clip named, why in a few words; ffmpeg's lines to the console.
    audio = await asTool(api.readPcm(m.path, found.clip.in, found.clip.duration * found.clip.speed), clipLabel(p, found.clip));
    offset = found.clip.start;
    speed = found.clip.speed;
    curved = hasCurve(found.clip) ? found.clip : null;
  } else {
    // Whole project: render the audio mix once, then transcribe it.
    const wav = await api.workPath('mix.wav');
    try {
      const r = await runExport({ outPath: wav, format: 'wav', width: 2, height: 2, fps: 30, quality: 'medium' }, () => undefined, { cancelled: false });
      if (!r.ok) throw new Error(r.error ?? 'mix failed');
      audio = await api.readPcm(wav, 0, projectDuration(p));
    } finally {
      // Read into memory (or failed): the file is of no further use, and a long project's mix is large.
      await api.removeWorkFile(wav).catch(() => undefined);
    }
  }
  if (audio.length < 1600) throw new Error(t('ai.noAudio'));
  // Whisper detects no language: a run without one ('auto' of older versions, null) uses the device's.
  const language = resolveAsrLanguage(opts.language, await loadSystemLanguages());
  // The samples go to the worker (transferred, so `audio` is empty afterwards): the length first, for the seams.
  const seconds = audio.length / ASR_SAMPLE_RATE;
  const heard = await transcribe(audio, opts.model, language, onProgress);
  // The project's size is read after the wait: it may have changed, and placeSubtitles reads it now too.
  const chunks = captionLines(heard, seconds, lineLimit(useEditor.getState().project.settings));
  // Along a speed curve each phrase is placed where its words are actually heard.
  if (curved) {
    const clip = curved;
    return placeSubtitles(chunks.map((c) => ({ ...c, start: localAtSource(clip, c.start), end: localAtSource(clip, c.end) })), offset, 1, true, true);
  }
  return placeSubtitles(chunks, offset, speed, true, true);
}

function srtTime(t0: number): string {
  // HH:MM:SS,mmm
  const ms = Math.round(t0 * 1000);
  const h = Math.floor(ms / 3600000);
  const m = Math.floor(ms / 60000) % 60;
  const s = Math.floor(ms / 1000) % 60;
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms % 1000, 3)}`;
}

/**
 * Writes the text clips (the subtitle track if there is one) as an .srt file. 'empty': the project has no text to
 * write, so nothing was asked; 'cancelled': the save window was closed without a file.
 */
export async function exportSrt(): Promise<'saved' | 'empty' | 'cancelled'> {
  const p = useEditor.getState().project;
  const subsTrack = p.tracks.find((tr) => tr.name === t('ai.subsTrack') && tr.clips.some((c) => c.type === 'text'));
  const clips = (subsTrack ? subsTrack.clips : p.tracks.flatMap((tr) => tr.clips))
    .filter((c) => c.type === 'text' && c.text)
    .sort((a, b) => a.start - b.start);
  if (clips.length === 0) return 'empty';
  const body = clips.map((c, i) => `${i + 1}\n${srtTime(c.start)} --> ${srtTime(clipEnd(c))}\n${c.text!.content}\n`).join('\n');
  const path = await api.saveFileDialog(`${p.name || 'subtitles'}.srt`, [{ name: 'SubRip', extensions: ['srt'] }]);
  if (!path) return 'cancelled';
  await api.writeText(path, body);
  return 'saved';
}

async function loadImagePixels(url: string): Promise<{ data: Uint8ClampedArray; width: number; height: number; canvas: HTMLCanvasElement }> {
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.src = url;
  await img.decode();
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(img, 0, 0);
  return { data: ctx.getImageData(0, 0, canvas.width, canvas.height).data, width: canvas.width, height: canvas.height, canvas };
}

/**
 * Freeze frame with the person cut out: the video under the playhead stops for
 * `seconds` on a dimmed, blurred frame while the person lifted from that frame
 * stands in front of it with an outline. `cut` makes the matte (the AI model by
 * default). Returns false when there is no video under the playhead.
 */
export async function freezeCutout(onProgress: (p: AiProgress) => void, seconds = 2, cut: typeof matte = matte): Promise<boolean> {
  const g = await grabFrozenFrame();
  if (!g) return false;
  const { data, width, height, canvas } = await loadImagePixels(mediaUrl(g.still.path));
  const alpha = await cut(new Uint8Array(data), width, height, MATTE_MODEL.id, onProgress);
  const ctx = canvas.getContext('2d')!;
  const px = ctx.getImageData(0, 0, width, height);
  for (let i = 0; i < alpha.length; i++) px.data[i * 4 + 3] = alpha[i];
  ctx.putImageData(px, 0, 0);
  const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/png'));
  if (!blob) throw new Error('PNG encoding failed');
  const path = await api.workPath(`${g.media.name.replace(/\.[^.]+$/, '')}-hero.png`);
  await api.writeBinary(path, new Uint8Array(await blob.arrayBuffer()));
  const [hero] = await importFiles([path]);
  if (!hero) throw new Error('Could not read the cut-out picture');
  placeFrozenFrame(g, seconds, hero, matteEdges(alpha, width, height));
  return true;
}

/** Matte value from which a pixel counts as part of the cut-out (the outline draws a line around fainter ones too faint to see). */
const EDGE_ALPHA = 8;

/**
 * Sides of the picture the cut-out runs into: a pixel of it on that side's border, or closer to it than
 * the outline reaches (1% of the width covers the outline's default width), so its line would cross the edge.
 */
export function matteEdges(alpha: ArrayLike<number>, width: number, height: number): PictureEdges {
  const band = Math.min(Math.max(1, Math.ceil(width * 0.01)), width, height);
  const rows = (y0: number, y1: number) => {
    for (let y = y0; y < y1; y++) for (let x = 0; x < width; x++) if (alpha[y * width + x] >= EDGE_ALPHA) return true;
    return false;
  };
  const cols = (x0: number, x1: number) => {
    for (let y = 0; y < height; y++) for (let x = x0; x < x1; x++) if (alpha[y * width + x] >= EDGE_ALPHA) return true;
    return false;
  };
  return { left: cols(0, band), top: rows(0, band), right: cols(width - band, width), bottom: rows(height - band, height) };
}

/**
 * Removes the background of an image or video clip with an AI matte and
 * replaces the clip's media with a transparent copy (PNG or VP9 WebM).
 */
export async function removeBackground(clipId: string, onProgress: (p: AiProgress) => void, cancel: CancelFlag): Promise<void> {
  const p = useEditor.getState().project;
  const found = findClip(p, clipId);
  const m = found?.clip.mediaId ? p.media.find((x) => x.id === found.clip.mediaId) : undefined;
  if (!found || !m || (found.clip.type !== 'video' && found.clip.type !== 'image')) throw new Error(t('toast.selectClipFirst'));
  if (found.track.locked) throw new Error(t('dyn.clipLocked'));
  const clip = found.clip;
  const base = m.name.replace(/\.[^.]+$/, '');
  // The clip's file that cannot be read, or its copy that cannot be made: the clip named, why in a few words; what
  // ffmpeg (or for a picture, the browser) said to the console. The AI model's own errors stay as they are.
  const label = clipLabel(p, clip);

  if (clip.type === 'image') {
    const rt = useEditor.getState().runtime[m.id];
    const { data, width, height, canvas } = await asTool(loadImagePixels(mediaUrl(rt?.proxyPath ?? m.path)), label);
    const alpha = await matte(new Uint8Array(data), width, height, MATTE_MODEL.id, onProgress);
    const ctx = canvas.getContext('2d')!;
    const out = ctx.getImageData(0, 0, width, height);
    for (let i = 0; i < alpha.length; i++) out.data[i * 4 + 3] = alpha[i];
    ctx.putImageData(out, 0, 0);
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/png'));
    if (!blob) throw new Error('PNG encoding failed');
    const path = await api.workPath(`${base}-nobg.png`);
    await api.writeBinary(path, new Uint8Array(await blob.arrayBuffer()));
    const [asset] = await importFiles([path]);
    if (asset) edit((d) => swapClipMedia(d, clipId, asset.id));
    return;
  }

  // Video: matte every source frame at reduced size, then bake it at full resolution.
  // Media entries come from the project file as they are: a rate that is not a positive number means 30.
  const fps = Number.isFinite(m.fps) && m.fps > 0 ? m.fps : 30;
  const sourceDuration = clip.duration * clip.speed;
  const scale = Math.min(1, 512 / Math.max(m.width, m.height));
  const mw = Math.max(2, Math.round((m.width * scale) / 2) * 2);
  const mh = Math.max(2, Math.round((m.height * scale) / 2) * 2);
  const total = Math.max(1, Math.round(sourceDuration * fps));
  const out = await api.workPath(`${base}-nobg.webm`);
  const dec = await asTool(mediaWorker.decoderOpen({ path: m.path, sourceIn: clip.in, speed: 1, fps, width: mw, height: mh, duration: sourceDuration, format: 'rgba', ...loadField('copy') }), label);
  const job = await asTool(
    mediaWorker.matteStart({
      source: m.path,
      sourceIn: clip.in,
      duration: sourceDuration,
      fps,
      matteWidth: mw,
      matteHeight: mh,
      withAudio: m.hasAudio,
      outPath: out,
      ...loadField('copy'),
    }),
    label,
  );
  // The file broke off before the clip's end (main/render.ts decoderRead): no copy is made, or its rest would stand
  // still behind the last matte.
  let whole = true;
  const notWhole = (e: unknown): never => {
    if (e instanceof Error && decoderBreak(e.message)) whole = false;
    throw e;
  };
  try {
    let last: Uint8Array | null = null;
    for (let k = 0; k < total; k++) {
      if (cancel.cancelled) throw new Error('cancelled');
      const frame = await asTool(mediaWorker.decoderRead(dec).catch(notWhole), label);
      const alpha: Uint8Array | null = frame ? await matte(frame, mw, mh, MATTE_MODEL.id, onProgress) : last;
      if (!alpha) break;
      last = alpha;
      await asTool(mediaWorker.exportFrame(job, alpha.slice()), label);
      onProgress({ stage: 'frames', progress: (k + 1) / total, file: `${formatTimecode(k / fps, fps)}` });
    }
    const r = await asTool(mediaWorker.exportFinish(job), label);
    if (!r.ok) throw new Error(toolFailText(r.error ?? 'Encoding failed', label));
  } catch (e) {
    await mediaWorker.exportCancel(job);
    // What ffmpeg said went to the console (asTool).
    if (!whole) throw new Error(t('ai.readBroke', { name: label }));
    throw e;
  } finally {
    await mediaWorker.decoderClose(dec);
  }
  const [asset] = await importFiles([out]);
  // The copy holds the clip's stretch of the file from its start, sound included: it takes over the
  // beat settings of the file it replaces, the grid moved with it (one undo step).
  const timing = { offset: clip.in, length: sourceDuration };
  if (asset) edit((d) => swapClipMedia(d, clipId, asset.id, (c) => void (c.in = 0), timing));
}
