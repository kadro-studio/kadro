// High-level editing commands used by menus, shortcuts and panels.
import type { Draft } from 'immer';
import {
  clipEnd,
  createProject,
  DEFAULT_TEXT_DURATION,
  defaultShape,
  defaultTextStyle,
  findClip,
  findTrack,
  makeClip,
  makeTrack,
  mediaMap,
  nextTrackName,
  normalizeProject,
  projectDuration,
  tracksOfKind,
  uid,
} from '../core/project';
import {
  clearRange,
  closeGaps,
  cloneClip,
  insertClip,
  placeClip,
  removeClips,
  rippleDelete,
  setClipSpeed,
} from '../core/edit';
import { edgePartners, insertGap, partnersOf, relink, speedRatio, splitLinked, withPartners } from '../core/links';
import { clipLabel, reversedName } from '../core/clipNames';
import { carryBeatSettings, stillPlays } from '../core/mediaswap';
import { TEXT_PRESETS } from '../core/textPresets';
import { clamp, EPS, snapToFrame } from '../core/time';
import type { Clip, ClipType, Crop, FadeCurve, Marker, MediaAsset, Project, ShapeKind, Track, TrackKind } from '../core/types';
import type { I18nKey } from '../i18n';
import { clipHasAudio } from '../core/scene';
import { hasCurve, MAX_SPEED, MIN_SPEED, mirrorCurve, smoothOf, sourceTimeAt, speedRange } from '../core/speed';
import { clearWaveforms } from '../engine/waveforms';
import { api } from '../api';
import { loadArg } from './perf';
import { ask, askText } from './prompt';
import { APP_NAME } from '../../shared/brand';
import { t, useLang } from '../i18n';
import { fxName } from '../engine/fx/types';
import { analyzeMedia, confirmTransparent, errText, importFiles, repairLiveMedia } from './media';
import { toolFailText } from './readFail';
import {
  commitPreview,
  edit,
  isDirty,
  loadProject,
  markSaved,
  select,
  toast,
  useEditor,
  type DialogKind,
  type LeftTab,
} from './editor';
import { forgetRecent, rememberRecent, setPrefs, usePrefs } from './prefs';
import { applyLookTo, prepareLook, scaledTextStyle, usePresets } from './presets';

/** Length of photos, titles and elements when added (Preferences → General). */
function stillDuration(): number {
  return Math.max(0.5, usePrefs.getState().stillDuration || 5);
}
import { clearAutosave } from './autosave';
import { captionOffset, isTallFrame } from './safezones';
import { getFx } from '../engine/fx/registry';
import { loadLut } from '../engine/lut';
import { registerProjectFx, withEmbeddedFx } from './fxProject';

const st = () => useEditor.getState();
const fps = () => st().project.settings.fps;
const frameLen = () => 1 / fps();

function trackIn(d: Draft<Project>, id: string): Track | undefined {
  return d.tracks.find((tr) => tr.id === id);
}

function isFree(track: Track, start: number, end: number): boolean {
  return !track.clips.some((c) => c.start < end - EPS && clipEnd(c) > start + EPS);
}

/** First unlocked track of a kind with free space in [start, end). */
function freeTrack(p: Project, kind: TrackKind, start: number, end: number, preferId?: string): Track | null {
  const tracks = tracksOfKind(p, kind).filter((tr) => !tr.locked);
  const preferred = preferId ? tracks.find((tr) => tr.id === preferId) : undefined;
  if (preferred && isFree(preferred, start, end)) return preferred;
  return tracks.find((tr) => isFree(tr, start, end)) ?? null;
}

/** Adds a new track and returns its id (inside a recipe). */
export function addTrackDraft(d: Draft<Project>, kind: TrackKind): Track {
  const track = makeTrack(kind, nextTrackName(d as Project, kind));
  if (kind === 'video') {
    const lastVideo = d.tracks.map((tr) => tr.kind).lastIndexOf('video');
    d.tracks.splice(lastVideo + 1, 0, track);
  } else {
    d.tracks.push(track);
  }
  return d.tracks.find((tr) => tr.id === track.id)!;
}

// ---------------------------------------------------------------------------
// Adding clips

export interface PlaceOptions {
  /** Target track; when omitted a free track of the right kind is found or created. */
  trackId?: string;
  /** Timeline time; defaults to the playhead. */
  time?: number;
  /** Overwrite clips under the new clip instead of looking for free space. */
  overwrite?: boolean;
  /** Put the clip on a newly created track. */
  newTrack?: boolean;
  /** Insert edit on the target track: later clips move right to make room. */
  insert?: boolean;
  /** Make a file's clip a whole number of frames long, so that the next clip can start exactly at its end. */
  wholeFrames?: boolean;
}

/**
 * Audio track for the sound of a video placed on `video`: the one with the same
 * number (V1 → A1) when it has room, else any with room, else a new one. Music
 * already there is never overwritten. In an insert edit the same-number track
 * is used, as the insert makes room on it.
 */
function soundTrackFor(d: Draft<Project>, video: Track, sound: Clip, insert: boolean): Track {
  const audio = d.tracks.filter((tr) => tr.kind === 'audio');
  const same = audio[d.tracks.filter((tr) => tr.kind === 'video').indexOf(video)];
  if (same && !same.locked && (insert || isFree(same, sound.start, clipEnd(sound)))) return same;
  const free = insert ? undefined : audio.find((tr) => !tr.locked && isFree(tr, sound.start, clipEnd(sound)));
  return free ?? addTrackDraft(d, 'audio');
}

/**
 * Audio track for a video's sound when it is detached, so the mix sounds as it did: a track as soloed
 * as the video's, not muted, at the video track's volume or at 1. The same-number track when it fits,
 * else any that fits, else a new one (soloed when the video's track is). `gain` is what the sound's
 * volume is multiplied by: the video track's volume, unless the track plays at that volume already.
 */
function detachTrackFor(d: Draft<Project>, video: Track, sound: Clip): { track: Track; gain: number } {
  const audio = d.tracks.filter((tr) => tr.kind === 'audio');
  const same = audio[d.tracks.filter((tr) => tr.kind === 'video').indexOf(video)];
  const solo = !!video.solo;
  const fits = (tr: Track) =>
    !tr.locked && !tr.muted && !!tr.solo === solo && (tr.volume === video.volume || tr.volume === 1) && isFree(tr, sound.start, clipEnd(sound));
  let track = same && fits(same) ? same : audio.find(fits);
  if (!track) {
    track = addTrackDraft(d, 'audio');
    if (solo) track.solo = true;
  }
  return { track, gain: track.volume === video.volume || !Number.isFinite(video.volume) ? 1 : video.volume };
}

/** A detached sound as its video's track played it: muted with that track, its volume and volume keys times `gain`. */
function asPlayed(audio: Clip, muted: boolean, gain: number): Clip {
  if (!muted && gain === 1) return audio;
  const keys = audio.keyframes.volume;
  return {
    ...audio,
    muted: audio.muted || muted,
    volume: audio.volume * gain,
    keyframes: keys ? { ...audio.keyframes, volume: keys.map((k) => ({ ...k, v: k.v * gain })) } : audio.keyframes,
  };
}

/** Puts a new clip on the timeline; `sound` is a video's own sound, placed on an audio track below it. */
function placeNewClip(clip: Clip, kind: TrackKind, opts: PlaceOptions, sound?: Clip): void {
  const p = st().project;
  clip.start = snapToFrame(Math.max(0, opts.time ?? st().playhead), fps());
  const end = clipEnd(clip);
  if (sound) sound.start = clip.start;
  edit((d) => {
    let track: Track | undefined;
    if (opts.trackId && !opts.newTrack) {
      const target = trackIn(d, opts.trackId);
      if (target && target.kind === kind && !target.locked) track = target;
    }
    if (opts.newTrack) {
      track = addTrackDraft(d, kind);
      insertClip(track, clip);
    } else if (track && opts.insert) {
      // Cut whatever straddles the insertion point and push the rest (with linked sound) right.
      const soundTrack = sound ? soundTrackFor(d, track, sound, true) : null;
      insertGap(d, soundTrack ? [track.id, soundTrack.id] : [track.id], clip.start, clip.duration, frameLen(), st().linking);
      insertClip(track, clip);
      if (sound && soundTrack) insertClip(soundTrack, sound);
      return;
    } else if (track && opts.overwrite) {
      placeClip(track, clip);
    } else {
      if (!track || !isFree(track, clip.start, end)) {
        const free = freeTrack(p, kind, clip.start, end, opts.trackId);
        track = free ? trackIn(d, free.id) : addTrackDraft(d, kind);
      }
      insertClip(track!, clip);
    }
    if (sound) insertClip(soundTrackFor(d, track!, sound, false), sound);
  });
  select(sound ? [clip.id, sound.id] : [clip.id]);
}

function clipTypeFor(media: MediaAsset): ClipType {
  return media.kind === 'image' ? 'image' : media.kind === 'audio' ? 'audio' : 'video';
}

const COMMON_FPS = [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60];
const evenPx = (n: number) => Math.max(16, Math.round(n / 2) * 2);

/**
 * A new project in automatic format takes the size and frame rate of the first
 * video or photo put on the timeline (a phone's vertical video makes it vertical).
 * Photos and very large videos are scaled down to a sensible frame.
 */
export function adaptToFirstMedia(m: MediaAsset): void {
  const p = st().project;
  if (!p.autoFormat || (m.kind !== 'video' && m.kind !== 'image') || !m.width || !m.height) return;
  if (p.tracks.some((tr) => tr.clips.some((c) => c.mediaId && c.type !== 'audio'))) return;
  const limit = m.kind === 'image' ? 1920 : 3840;
  const k = Math.min(1, limit / Math.max(m.width, m.height));
  const width = evenPx(m.width * k);
  const height = evenPx(m.height * k);
  const near = m.kind === 'video' && m.fps > 0 ? COMMON_FPS.reduce((a, b) => (Math.abs(b - m.fps) < Math.abs(a - m.fps) ? b : a)) : 0;
  const fps = near && Math.abs(near - m.fps) < 0.6 ? near : p.settings.fps;
  edit((d) => {
    d.settings.width = width;
    d.settings.height = height;
    d.settings.fps = fps;
    delete d.autoFormat;
  });
  toast(t('project.adapted', { w: width, h: height, fps }));
}

export function addMediaClip(mediaId: string, opts: PlaceOptions = {}): void {
  const media = st().project.media.find((m) => m.id === mediaId);
  if (!media) return;
  adaptToFirstMedia(media);
  let type = clipTypeFor(media);
  let kind: TrackKind = type === 'audio' ? 'audio' : 'video';
  // A video dropped on an audio track contributes only its sound.
  const target = opts.trackId ? findTrack(st().project, opts.trackId) : null;
  if (target && target.kind === 'audio' && type === 'video' && media.hasAudio) {
    type = 'audio';
    kind = 'audio';
  }
  const timeBased = type === 'video' || type === 'audio';
  let duration = timeBased && media.duration > 0 ? media.duration : stillDuration();
  if (opts.wholeFrames) {
    // The part of a frame at the end is left out. A file gives its length to a millionth of a second and its rate rounded,
    // so 61 frames can come out as 60.99999: a thousandth of a frame short still counts as the whole frame.
    duration = Math.max(1, Math.floor(duration * fps() + 1e-3)) / fps();
  }
  const clip = makeClip(type, { name: media.name, mediaId, duration });
  // Like Vegas: a video's sound goes to an audio track, linked to the picture.
  if (type === 'video' && media.hasAudio && usePrefs.getState().splitAudio) {
    clip.link = uid();
    clip.detached = true;
    placeNewClip(clip, kind, opts, makeClip('audio', { name: media.name, mediaId, duration, link: clip.link }));
    return;
  }
  placeNewClip(clip, kind, opts);
}

export function addTextClip(presetId: string, opts: PlaceOptions = {}, content?: string): void {
  const preset = TEXT_PRESETS.find((p) => p.id === presetId) ?? TEXT_PRESETS[0];
  const { width, height } = st().project.settings;
  const k = Math.min(width, height) / 1080;
  const style = { ...defaultTextStyle(), ...preset.style, content: content ?? t(preset.sampleKey) };
  style.fontSize = Math.round(style.fontSize * k);
  style.backgroundPadding = Math.round(style.backgroundPadding * k);
  style.strokeWidth = Math.round(style.strokeWidth * k * 10) / 10;
  style.shadowBlur = Math.round(style.shadowBlur * k);
  style.letterSpacing = Math.round(style.letterSpacing * k);
  const clip = makeClip('text', {
    name: style.content.split('\n')[0],
    duration: DEFAULT_TEXT_DURATION,
    text: style,
    animIn: { type: preset.animIn, duration: preset.animIn === 'typewriter' ? 1.5 : 0.5 },
    animOut: { type: preset.animOut, duration: 0.5 },
  });
  clip.transform.x = Math.round(preset.x * width);
  // Subtitles in a tall frame stand above the part the platforms cover, like the automatic ones.
  clip.transform.y =
    preset.id === 'caption' && isTallFrame(width, height) ? captionOffset(style, style.content.split('\n').length, height) : Math.round(preset.y * height);
  placeNewClip(clip, 'video', opts);
}

/** Title in one of the user's saved styles. */
export function addTextFromPreset(presetId: string, opts: PlaceOptions = {}): void {
  const preset = usePresets.getState().text.find((p) => p.id === presetId);
  if (!preset) return;
  const frame = st().project.settings;
  const style = scaledTextStyle(preset, frame);
  const clip = makeClip('text', {
    name: style.content.split('\n')[0],
    duration: DEFAULT_TEXT_DURATION,
    text: style,
    animIn: { ...preset.animIn },
    animOut: { ...preset.animOut },
  });
  clip.transform.x = Math.round(preset.x * frame.width);
  clip.transform.y = Math.round(preset.y * frame.height);
  placeNewClip(clip, 'video', opts);
}

/** Applies one of the user's saved looks (colour + effects) to clips. */
export async function applyLookPreset(clipIds: string[], presetId: string): Promise<void> {
  const preset = usePresets.getState().looks.find((p) => p.id === presetId);
  if (!preset) return;
  const p = st().project;
  const ids = clipIds.filter((id) => {
    const f = findClip(p, id);
    return f && f.clip.type !== 'audio' && !f.track.locked;
  });
  if (ids.length === 0) {
    if (!takersLocked(clipIds)) toast(t('toast.selectClipFirst'));
    return;
  }
  await prepareLook(preset.look);
  updateClips(ids, (c) => applyLookTo(c, preset.look));
}

/** Puts a LUT from the library on clips. */
export async function applyLutToClips(clipIds: string[], lut: { path: string; name: string }): Promise<void> {
  const p = st().project;
  const ids = clipIds.filter((id) => {
    const f = findClip(p, id);
    return f && f.clip.type !== 'audio' && !f.track.locked;
  });
  if (ids.length === 0) {
    if (!takersLocked(clipIds)) toast(t('toast.selectClipFirst'));
    return;
  }
  if (!(await loadLut(lut.path))) {
    toast(t('toast.lutFailed'), 'error');
    return;
  }
  updateClips(ids, (c) => {
    c.lut = { path: lut.path, name: lut.name, amount: 100 };
  });
}

/** Adjustment layer: effects and colour on it apply to all tracks below. */
export function addAdjustmentClip(opts: PlaceOptions = {}): void {
  const clip = makeClip('adjustment', { name: t('elements.adjustment'), duration: stillDuration() });
  placeNewClip(clip, 'video', opts);
}

export function addShapeClip(kind: ShapeKind, opts: PlaceOptions = {}): void {
  const clip = makeClip('shape', { name: t(`shape.${kind}` as I18nKey), duration: stillDuration(), shape: defaultShape(kind) });
  placeNewClip(clip, 'video', opts);
}

/** Animated generator element (overlay or background). */
export function addOverlayClip(defId: string, opts: PlaceOptions = {}): void {
  const def = getFx(defId);
  if (!def || def.kind !== 'generator') return;
  const colors = def.colors ?? ['#ffffff', '#ffffff'];
  const clip = makeClip('overlay', {
    name: fxName(def, useLang.getState().lang),
    duration: stillDuration(),
    overlay: { id: def.id, params: {}, colorA: colors[0], colorB: colors[1] },
    blend: (def.blend as Clip['blend']) ?? 'normal',
  });
  placeNewClip(clip, 'video', opts);
}

/** Emoji sticker: a text layer drawn with the colour emoji font. */
export function addSticker(emoji: string, opts: PlaceOptions = {}): void {
  const { width, height } = st().project.settings;
  const k = Math.min(width, height) / 1080;
  const clip = makeClip('text', {
    name: emoji,
    duration: 3,
    text: { ...defaultTextStyle(), content: emoji, fontFamily: 'Segoe UI Emoji', fontSize: Math.round(260 * k), bold: false, weight: 400 },
  });
  clip.animIn = { type: 'pop', duration: 0.4 };
  clip.animOut = { type: 'fade', duration: 0.3 };
  placeNewClip(clip, 'video', opts);
}

export function addColorClip(color: string, opts: PlaceOptions = {}): void {
  const clip = makeClip('color', { name: color, color, duration: stillDuration() });
  placeNewClip(clip, 'video', opts);
}

// ---------------------------------------------------------------------------
// Clip editing

export function updateClip(id: string, recipe: (c: Draft<Clip>) => void): void {
  edit((d) => {
    for (const tr of d.tracks) {
      const c = tr.clips.find((x) => x.id === id);
      if (c) {
        recipe(c);
        return;
      }
    }
  });
}

export function updateClips(ids: string[], recipe: (c: Draft<Clip>) => void): void {
  const set = new Set(ids);
  edit((d) => {
    for (const tr of d.tracks) for (const c of tr.clips) if (set.has(c.id)) recipe(c);
  });
}

/**
 * True, with a message, when every one of these clips is on a locked track: what the user asked for then changes nothing,
 * neither their linked clips nor others at the same time. One clip on an unlocked track is enough to go on (the locked
 * ones are left out). updateClip and updateClips do not ask: who calls them does.
 */
export function allLocked(ids: string[]): boolean {
  const p = st().project;
  const found = ids.map((id) => findClip(p, id)).filter((f) => !!f);
  if (found.length === 0 || found.some((f) => !f.track.locked)) return false;
  toast(t('dyn.clipLocked'), 'error');
  return true;
}

/** allLocked for a change that only some clips can take (by default all but sound clips): the others do not count. */
function takersLocked(ids: string[], takes = (c: Clip): boolean => c.type !== 'audio'): boolean {
  const p = st().project;
  return allLocked(ids.filter((id) => {
    const f = findClip(p, id);
    return !!f && takes(f.clip);
  }));
}

function editableSelection(): string[] {
  const p = st().project;
  return st().selection.filter((id) => {
    const f = findClip(p, id);
    return f && !f.track.locked;
  });
}

/**
 * Cuts clips at `time` (the selection, or everything there); linked partners are cut with them. Clips asked for by name
 * that are all on locked tracks stop it: it must not cut their partners alone, nor everything else there instead.
 */
export function splitAt(time: number, ids?: string[], linked = st().linking): void {
  if (ids && allLocked(ids)) return;
  const p = st().project;
  const tt = snapToFrame(time, fps());
  let targets = ids ?? editableSelection();
  if (linked) targets = withPartners(p, targets);
  targets = targets.filter((id) => {
    const f = findClip(p, id);
    return f && !f.track.locked && tt > f.clip.start && tt < clipEnd(f.clip);
  });
  if (targets.length === 0) {
    for (const tr of p.tracks) {
      if (tr.locked) continue;
      for (const c of tr.clips) if (tt > c.start && tt < clipEnd(c)) targets.push(c.id);
    }
  }
  if (targets.length === 0) {
    toast(t('toast.noClipAtPlayhead'));
    return;
  }
  const newIds: string[] = [];
  edit((d) => {
    const done = new Set<string>();
    for (const id of targets) {
      if (done.has(id)) continue;
      for (const [from, right] of splitLinked(d, id, tt, frameLen(), linked)) {
        done.add(from);
        newIds.push(right);
      }
    }
  });
  if (st().selection.length > 0) select(newIds);
}

export function splitAtPlayhead(): void {
  splitAt(st().playhead);
}

/** Cuts every unlocked track at `time`, whatever is selected. */
export function splitAllTracks(time = st().playhead): void {
  const tt = snapToFrame(time, fps());
  const ids = st()
    .project.tracks.filter((tr) => !tr.locked)
    .flatMap((tr) => tr.clips.filter((c) => tt > c.start && tt < clipEnd(c)).map((c) => c.id));
  if (ids.length === 0) {
    toast(t('toast.noClipAtPlayhead'));
    return;
  }
  splitAt(tt, ids);
}

/** Mutes the selected clips, or unmutes them when all are muted already. */
export function toggleMuteSelection(): void {
  const p = st().project;
  const media = mediaMap(p);
  const ids = editableSelection().filter((id) => {
    const f = findClip(p, id);
    return f && clipHasAudio(f.clip, media);
  });
  if (ids.length === 0) return;
  const mute = ids.some((id) => !findClip(p, id)!.clip.muted);
  updateClips(ids, (c) => {
    c.muted = mute;
  });
}

export function deleteSelection(ripple = false): void {
  const ids = new Set(editableSelection());
  if (ids.size === 0) return;
  edit((d) => {
    if (ripple) rippleDelete(d, ids);
    else removeClips(d, ids);
  });
  select([]);
}

export function duplicateSelection(): void {
  const ids = editableSelection();
  if (ids.length === 0) return;
  const newIds: string[] = [];
  edit((d) => {
    const copies: Clip[] = [];
    for (const id of ids) {
      const tr = d.tracks.find((x) => x.clips.some((c) => c.id === id));
      const src = tr?.clips.find((c) => c.id === id);
      if (!tr || !src) continue;
      const copy = cloneClip(src as Clip);
      copy.start = clipEnd(src);
      copy.transition = { ...copy.transition, type: 'none' };
      // Insert edit: push later clips on the track to make room.
      for (const c of tr.clips) if (c.start >= copy.start - EPS) c.start += copy.duration;
      insertClip(tr, copy);
      copies.push(copy);
      newIds.push(copy.id);
    }
    relink(copies);
  });
  select(newIds);
}

/** Text our last clip copy left on the system clipboard (see pasteFromClipboard). */
let copyMark: string | null = null;

export function copySelection(): void {
  const p = st().project;
  const found = st().selection.map((id) => findClip(p, id)).filter((f) => !!f);
  if (found.length === 0) return;
  const minStart = Math.min(...found.map((f) => f.clip.start));
  useEditor.setState({
    clipboard: { clips: found.map((f) => ({ clip: { ...structuredClone(f.clip), start: f.clip.start - minStart }, trackId: f.track.id })) },
  });
  // Like any copy, this replaces what other programs copied: their files or text no longer win on paste.
  copyMark = found.map((f) => f.clip.name).join('\n') || APP_NAME;
  void api.writeClipboardText(copyMark).catch(() => (copyMark = null));
}

/**
 * Ctrl+V: whatever was copied last. Files and pictures from other programs go to
 * the media bin and onto the timeline at the playhead (or the given time), text becomes a title, and
 * clips copied here are pasted as before.
 */
export async function pasteFromClipboard(time = st().playhead): Promise<void> {
  const sys = await api.readClipboard().catch(() => null);
  if (sys?.files.length) {
    const assets = await importFiles(sys.files);
    // Pictures saved from the clipboard get a readable name instead of their hash.
    const pictures = assets.filter((a) => /^pasted-[0-9a-f]{12}\.(png|jpg)$/.test(a.name)).map((a) => a.id);
    if (pictures.length) {
      edit((d) => {
        for (const m of d.media) if (pictures.includes(m.id)) m.name = t('paste.picture');
      });
    }
    let at = time;
    const ids: string[] = [];
    for (const a of assets) {
      addMediaClip(a.id, { time: at });
      const added = findClip(st().project, st().selection[0] ?? '')?.clip;
      if (!added) continue;
      ids.push(added.id);
      at = clipEnd(added);
    }
    if (ids.length) {
      select(ids);
      toast(t('paste.media', { n: ids.length }), 'success');
    }
    return;
  }
  const text = sys?.text.trim() ?? '';
  const cb = st().clipboard;
  if (text && text !== copyMark?.trim()) {
    addTextClip('title', { time }, text.slice(0, 1000));
    return;
  }
  if (cb && cb.clips.length) paste(time);
}

export function cutSelection(): void {
  copySelection();
  deleteSelection(false);
}

export function paste(time = st().playhead): void {
  const cb = st().clipboard;
  if (!cb || cb.clips.length === 0) return;
  const at = snapToFrame(time, fps());
  const newIds: string[] = [];
  edit((d) => {
    const copies: Clip[] = [];
    for (const { clip, trackId } of cb.clips) {
      const kind: TrackKind = clip.type === 'audio' ? 'audio' : 'video';
      let tr = trackIn(d, trackId);
      if (!tr || tr.locked || tr.kind !== kind) tr = d.tracks.find((x) => x.kind === kind && !x.locked) ?? addTrackDraft(d, kind);
      const copy = { ...structuredClone(clip), id: uid(), start: at + clip.start };
      placeClip(tr, copy);
      copies.push(copy);
      newIds.push(copy.id);
    }
    relink(copies);
  });
  select(newIds);
}

export type AttrGroup = 'transform' | 'color' | 'effects' | 'mask' | 'animation' | 'audio';
export const ATTR_GROUPS: AttrGroup[] = ['transform', 'color', 'effects', 'mask', 'animation', 'audio'];

/** Copies chosen attribute groups of the copied clip onto the selected clips. */
export function pasteAttributes(groups: AttrGroup[]): void {
  const src = st().clipboard?.clips[0]?.clip;
  const ids = editableSelection();
  if (!src || ids.length === 0) return;
  const g = new Set(groups);
  const clone = <T,>(v: T): T => structuredClone(v);
  updateClips(ids, (c) => {
    if (c.id === src.id) return;
    if (g.has('transform')) {
      c.transform = clone(src.transform);
      c.bgFill = src.bgFill;
      c.bgColor = src.bgColor;
      c.bgBlur = src.bgBlur;
      if (src.motionBlur) c.motionBlur = src.motionBlur;
      else delete c.motionBlur;
      for (const p of ['x', 'y', 'scale', 'rotation', 'opacity'] as const) {
        if (src.keyframes[p]) c.keyframes[p] = clone(src.keyframes[p]);
        else delete c.keyframes[p];
      }
    }
    if (g.has('color')) {
      c.adjust = clone(src.adjust);
      c.filter = clone(src.filter);
      c.lut = clone(src.lut);
      c.wheels = clone(src.wheels);
      c.curves = clone(src.curves);
      c.hsl = clone(src.hsl);
      c.chroma = clone(src.chroma);
      c.blend = src.blend;
    }
    if (g.has('effects')) c.effects = src.effects.map((e) => ({ ...clone(e), id: uid() }));
    if (g.has('mask')) {
      c.mask = clone(src.mask);
      c.crop = clone(src.crop);
    }
    if (g.has('animation')) {
      c.animIn = clone(src.animIn);
      c.animOut = clone(src.animOut);
      c.transition = clone(src.transition);
      if (src.animLoop) c.animLoop = clone(src.animLoop);
      else delete c.animLoop;
    }
    if (g.has('audio')) {
      c.volume = src.volume;
      c.fadeIn = src.fadeIn;
      c.fadeOut = src.fadeOut;
      // The fades' curves go with them; plain fades on the copied clip make the target's plain too (no curve key, as
      // setFade leaves a clip whose curve was never chosen).
      if (src.fadeInCurve) c.fadeInCurve = src.fadeInCurve;
      else delete c.fadeInCurve;
      if (src.fadeOutCurve) c.fadeOutCurve = src.fadeOutCurve;
      else delete c.fadeOutCurve;
      c.audioFx = clone(src.audioFx);
      if (src.keyframes.volume) c.keyframes.volume = clone(src.keyframes.volume);
      else delete c.keyframes.volume;
    }
  });
}

export function selectAll(): void {
  const p = st().project;
  select(p.tracks.filter((tr) => !tr.locked).flatMap((tr) => tr.clips.map((c) => c.id)));
}

/**
 * The sound clip a video's sound moves to, and the change that puts it on an audio
 * track and silences the video (to run inside an edit, alone or with more changes).
 * Null when the clip is no video with sound of its own. Built from the saved state
 * `p`, as drafts cannot be cloned. The preview and the export sound as before: the
 * sound keeps what the video's track did to it (muted, soloed, its volume).
 */
export function prepareDetach(p: Project, clipId: string): { audio: Clip; apply: (d: Draft<Project>) => void } | null {
  const f = findClip(p, clipId);
  if (!f || f.clip.type !== 'video' || !clipHasAudio(f.clip, mediaMap(p))) return null;
  const src = f.clip;
  const link = src.link ?? uid();
  const audio = makeClip('audio', {
    name: src.name,
    mediaId: src.mediaId,
    start: src.start,
    duration: src.duration,
    in: src.in,
    speed: src.speed,
    ...(src.speedCurve ? { speedCurve: structuredClone(src.speedCurve) } : {}),
    volume: src.volume,
    muted: src.muted,
    fadeIn: src.fadeIn,
    fadeOut: src.fadeOut,
    fadeInCurve: src.fadeInCurve,
    fadeOutCurve: src.fadeOutCurve,
    audioFx: structuredClone(src.audioFx),
    keyframes: src.keyframes.volume ? { volume: structuredClone(src.keyframes.volume) } : {},
    link,
  });
  return {
    audio,
    apply: (d) => {
      const v = d.tracks.flatMap((x) => x.clips).find((c) => c.id === clipId);
      const vt = d.tracks.find((x) => x.clips.some((c) => c.id === clipId));
      if (!v || !vt) return;
      const { track, gain } = detachTrackFor(d, vt, audio);
      insertClip(track, asPlayed(audio, !!vt.muted, gain));
      v.detached = true;
      v.link = link;
    },
  };
}

/** Moves a video's sound to a linked clip on an audio track; the video itself falls silent. */
export function detachAudio(clipId: string): void {
  const s = prepareDetach(st().project, clipId);
  if (!s || allLocked([clipId])) return;
  edit(s.apply);
  select([clipId, s.audio.id]);
}

/** Gives a video whose separate sound was deleted its own sound back. */
export function restoreAudio(clipId: string): void {
  if (allLocked([clipId])) return;
  updateClip(clipId, (c) => {
    c.detached = false;
    delete c.link;
  });
}

/**
 * Links clips so they are selected, moved, trimmed and cut together. One of them on a locked track stops it: linking only
 * the others would take them out of the pairs they are in.
 */
export function linkClips(ids: string[]): void {
  const p = st().project;
  const editable = ids.filter((id) => findClip(p, id));
  if (editable.length < 2) return;
  if (editable.some((id) => findClip(p, id)?.track.locked)) {
    toast(t('dyn.clipLocked'), 'error');
    return;
  }
  const link = uid();
  updateClips(editable, (c) => {
    c.link = link;
  });
  toast(t('link.done', { n: editable.length }), 'success');
}

/**
 * Unlinks clips from their partners, so each is edited on its own. A partner on a locked track keeps its link: left alone
 * with it, it no longer counts as linked (pairedLinks).
 */
export function unlinkClips(ids: string[]): void {
  if (allLocked(ids)) return;
  const p = st().project;
  const all = withPartners(p, ids).filter((id) => !findClip(p, id)?.track.locked);
  if (all.length === 0) return;
  updateClips(all, (c) => {
    delete c.link;
  });
  select(ids);
}

export const FADE_CURVES: FadeCurve[] = ['fast', 'linear', 'slow', 'smooth', 'sharp'];

/** Changes a clip's fade-in or fade-out (length and/or curve), and the linked partners' at the same edge (not on locked tracks). */
export function setFade(clipId: string, side: 'in' | 'out', patch: { len?: number; curve?: FadeCurve }): void {
  const p = st().project;
  const f = findClip(p, clipId);
  if (!f || allLocked([clipId])) return;
  const partners = st().linking ? edgePartners(p, f.clip, side === 'in' ? 'l' : 'r').filter((x) => !x.track.locked) : [];
  const ids = [clipId, ...partners.map((x) => x.clip.id)];
  updateClips(ids, (c) => {
    if (patch.len !== undefined) {
      const len = clamp(patch.len, 0, Math.max(0, c.duration - (side === 'in' ? c.fadeOut : c.fadeIn)));
      if (side === 'in') c.fadeIn = len;
      else c.fadeOut = len;
    }
    if (patch.curve) {
      if (side === 'in') c.fadeInCurve = patch.curve;
      else c.fadeOutCurve = patch.curve;
    }
  });
}

/**
 * The stored mean speeds a clip can take: 0.1×–16× without a speed curve; with
 * one, the means at which the curve's slowest and fastest moments stay within
 * 0.1×–16× (the moments scale with the mean). A curve that swings wider than those
 * limits allow (a hand-made file) gets 0.1×–16×, as a curve edit gives it.
 */
function speedLimits(c: Clip | undefined): { lo: number; hi: number; curved: boolean } {
  if (!c || !hasCurve(c)) return { lo: MIN_SPEED, hi: MAX_SPEED, curved: false };
  const r = speedRange(c);
  const lo = (MIN_SPEED * c.speed) / r.min;
  const hi = (MAX_SPEED * c.speed) / r.max;
  return lo > 0 && lo <= hi ? { lo, hi, curved: true } : { lo: MIN_SPEED, hi: MAX_SPEED, curved: false };
}

/**
 * A limit that a speed curve sets, moved inward onto the speed field's 0.01× steps (the field shows a
 * stored speed divided by the clip's smoothing factor `k`): the speed stopped there, the field and the
 * message then show one number, and that number typed back is taken as it is. A limit within rounding
 * of a step is that step.
 */
function onFieldStep(v: number, k: number, up: boolean): number {
  const x = (v / k) * 100;
  const n = Math.round(x);
  return ((Math.abs(x - n) <= 1e-9 ? n : up ? Math.ceil(x) : Math.floor(x)) / 100) * k;
}

/**
 * The clips a speed change moves (this one first), each one's speed relative to it, and the speeds they get. Partners on
 * locked tracks are left out: they keep their speed and set no limit.
 */
function fitSpeed(p: Project, clipId: string, speed: number, linking: boolean) {
  const ids = (linking ? withPartners(p, [clipId]) : [clipId]).filter((id) => {
    const f = findClip(p, id);
    if (f?.track.locked && id !== clipId) return false;
    const type = f?.clip.type;
    return type === 'video' || type === 'audio';
  });
  const main = findClip(p, clipId)?.clip;
  const tol = 0.5 / p.settings.fps;
  const clips = ids.map((id) => findClip(p, id)?.clip);
  const ratios = clips.map((member) => (main && member ? speedRatio(main, member, tol) : 1));
  const limits = clips.map(speedLimits);
  // What the limits of clips without a curve give (all there was before curves were looked at).
  let plainLo = Math.max(...ratios.map((r) => MIN_SPEED / r));
  let plainHi = Math.min(...ratios.map((r) => MAX_SPEED / r));
  const plainRoom = plainLo <= plainHi;
  if (!plainRoom) [plainLo, plainHi] = [MIN_SPEED, MAX_SPEED];
  // One range for all: no member may leave the speeds it can take.
  let exactLo = Math.max(...ratios.map((r, i) => limits[i].lo / r));
  let exactHi = Math.min(...ratios.map((r, i) => limits[i].hi / r));
  // Linked clips at different speeds whose curves leave them no speed in common: any speed would take one of them
  // past its range or give the two different lengths, so the speeds stay (speedLimitText says why). An empty range
  // without curves (a hand-made smoothing factor) falls back to this clip's own, as before curves were looked at.
  const apart = plainRoom && !(exactLo <= exactHi);
  if (!(exactLo <= exactHi)) ({ lo: exactLo, hi: exactHi } = speedLimits(main));
  // A side that a curve sets goes onto the field's steps (onFieldStep); one that only the plain limits set stays as it was.
  const k = main ? smoothOf(main) : 1;
  let lo = exactLo === plainLo ? exactLo : onFieldStep(exactLo, k, true);
  let hi = exactHi === plainHi ? exactHi : onFieldStep(exactHi, k, false);
  if (!(lo <= hi)) [lo, hi] = [exactLo, exactHi];
  const s = apart && main ? main.speed : clamp(speed, lo, hi);
  const speeds = apart ? clips.map((c) => c?.speed ?? s) : ratios.map((r, i) => (r === 1 && !limits[i].curved ? s : clamp(s * r, limits[i].lo, limits[i].hi)));
  return { ids, clips, ratios, limits, plainLo, plainHi, exactLo, exactHi, lo, hi, s, speeds, apart };
}

/**
 * Recipe that changes playback speed (`speed` is the clip's own stored speed);
 * the linked sound or picture keeps pace. A partner over the same stretch keeps
 * its ratio to this clip (the sound of a smoothed picture runs slower than the
 * copy), and the speed is limited so that every member stays within 0.1×–16×:
 * a clip with a speed curve at every moment of it (speedLimits; a limit a curve
 * sets lies on the speed field's 0.01× steps, onFieldStep; speedLimitText says
 * when that limited the speed). Without curves the limits are 0.1×–16× as before.
 * Linked clips whose curves leave them no speed in common keep their speeds.
 */
export function speedRecipe(clipId: string, speed: number): (d: Draft<Project>) => void {
  const p = st().project;
  const { ids, speeds, apart } = fitSpeed(p, clipId, speed, st().linking);
  if (apart) return () => {};
  return (d) => {
    ids.forEach((id, i) => {
      const mediaId = findClip(p, id)?.clip.mediaId;
      setClipSpeed(d, id, speeds[i], mediaId ? p.media.find((m) => m.id === mediaId) : undefined);
    });
  };
}

/** A speed as the speed texts show it: two decimals, two significant digits below 0.1×. */
function speedText(v: number): string {
  return `${v < 0.1 ? +v.toPrecision(2) : +v.toFixed(2)}×`;
}

/**
 * The message for a speed that speedRecipe(clipId, speed) limits because of a
 * speed curve (this clip's or a linked clip's: its slowest or fastest moment
 * would leave 0.1×–16×); null when the curves change nothing, as for clips
 * without one. Speeds are in the clip's shown units (a smoothed clip's stored
 * speed divided by its factor), as the speed field shows them; the speed it
 * stopped at and the means it can take are on the field's steps (onFieldStep).
 * Linked clips whose curves leave them no speed in common: why the speeds stay.
 */
export function speedLimitText(clipId: string, speed: number): string | null {
  const p = st().project;
  const main = findClip(p, clipId)?.clip;
  if (!main || !Number.isFinite(speed)) return null;
  const fit = fitSpeed(p, clipId, speed, st().linking);
  const at = fit.ids.indexOf(clipId);
  if (at < 0 || !fit.limits.some((l) => l.curved)) return null;
  if (fit.apart) return t('speed.curveApart');
  // What clips without a curve would have got (all there was before curves were looked at).
  const s0 = clamp(speed, fit.plainLo, fit.plainHi);
  const plain = fit.ratios.map((r) => (r === 1 ? s0 : clamp(s0 * r, MIN_SPEED, MAX_SPEED)));
  const near = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * Math.max(Math.abs(a), Math.abs(b));
  if (fit.speeds.every((v, i) => near(v, plain[i]))) return null;
  // The curve that stopped it: the one whose limit is the side reached (this clip's own first; the side as the curves set it, before it went onto the field's steps).
  const up = fit.s > s0;
  const bound = (i: number) => (up ? fit.limits[i].lo : fit.limits[i].hi) / fit.ratios[i];
  const order = [at, ...fit.ids.map((_, i) => i).filter((i) => i !== at)];
  const by =
    order.find((i) => fit.limits[i].curved && (near(fit.s, s0) ? !near(fit.speeds[i], plain[i]) : near(bound(i), up ? fit.exactLo : fit.exactHi))) ??
    order.find((i) => fit.limits[i].curved)!;
  const k = smoothOf(main);
  // A partner with this clip's curve (picture and sound curved by one edit) follows it: then it is this clip's curve that has no room.
  const follows = (i: number) => i === at || (fit.limits[i].curved && sameShape(fit.clips[i], main));
  const own = follows(by);
  let lo = MIN_SPEED / smoothOf(fit.clips[by] ?? main);
  let hi = MAX_SPEED / smoothOf(fit.clips[by] ?? main);
  if (own) {
    // This clip's moments, as each clip that follows its curve plays them, must stay within 0.1×–16×.
    const same = fit.ids.map((_, i) => i).filter(follows);
    const a = Math.max(...same.map((i) => MIN_SPEED / fit.ratios[i])) / k;
    const b = Math.min(...same.map((i) => MAX_SPEED / fit.ratios[i])) / k;
    [lo, hi] = a <= b ? [a, b] : [MIN_SPEED / k, MAX_SPEED / k];
  }
  return t(own ? 'speed.curveLimit' : 'speed.curveLimitLinked', {
    speed: speedText(fit.s / k),
    min: speedText(fit.lo / k),
    max: speedText(fit.hi / k),
    lo: speedText(lo),
    hi: speedText(hi),
  });
}

/** The same speed curve (one edit gives a picture and its sound the same points; a saved file, equal ones). */
function sameShape(a: Clip | undefined, b: Clip): boolean {
  const x = a?.speedCurve;
  const y = b.speedCurve;
  if (!x || !y) return false;
  return x === y || (x.length === y.length && x.every((q, i) => Math.abs(q.x - y[i].x) <= 1e-9 && Math.abs(q.v - y[i].v) <= 1e-9 * Math.abs(y[i].v)));
}

export function setSpeed(clipId: string, speed: number): void {
  if (findClip(st().project, clipId) && !allLocked([clipId])) edit(speedRecipe(clipId, speed));
}

function defaultParams(type: string): Record<string, number> | undefined {
  const def = getFx(type);
  return def ? Object.fromEntries(def.params.map((p) => [p.id, p.default])) : undefined;
}

export function applyTransition(clipId: string, type: string): void {
  applyTransitionTo([clipId], type);
}

/** Gives the transition to each clip that can take one (not a sound clip, not on a locked track), as one undo step. */
export function applyTransitionTo(clipIds: string[], type: string): void {
  const p = st().project;
  const ids = clipIds.filter((id) => {
    const f = findClip(p, id);
    return f && f.clip.type !== 'audio' && !f.track.locked;
  });
  if (ids.length === 0) {
    takersLocked(clipIds);
    return;
  }
  updateClips(ids, (c) => {
    // A new transition gets the user's default length; replacing one keeps its length.
    if (c.transition.type === 'none' || c.transition.duration <= 0) c.transition.duration = usePrefs.getState().transitionDuration;
    c.transition.type = type;
    c.transition.params = defaultParams(type);
  });
}

/** Appends a shader effect to the stack of each given clip. */
export function addEffect(clipIds: string[], type: string): void {
  const def = getFx(type);
  if (!def || def.kind !== 'effect') return;
  const p = st().project;
  const ids = clipIds.filter((id) => {
    const f = findClip(p, id);
    return f && f.clip.type !== 'audio' && f.clip.type !== 'color' && !f.track.locked;
  });
  if (ids.length === 0) {
    if (!takersLocked(clipIds, (c) => c.type !== 'audio' && c.type !== 'color')) toast(t('toast.selectClipFirst'));
    return;
  }
  updateClips(ids, (c) => {
    c.effects.push({ id: uid(), type, enabled: true, params: defaultParams(type) ?? {} });
  });
}

export function removeEffect(clipId: string, effectId: string): void {
  updateClip(clipId, (c) => {
    c.effects = c.effects.filter((e) => e.id !== effectId);
  });
}

export function moveEffect(clipId: string, effectId: string, dir: -1 | 1): void {
  updateClip(clipId, (c) => {
    const i = c.effects.findIndex((e) => e.id === effectId);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= c.effects.length) return;
    [c.effects[i], c.effects[j]] = [c.effects[j], c.effects[i]];
  });
}

export function applyFilter(clipIds: string[], filterId: string): void {
  const p = st().project;
  const ids = clipIds.filter((id) => {
    const f = findClip(p, id);
    return f && f.clip.type !== 'audio' && !f.track.locked;
  });
  if (ids.length === 0) {
    if (!takersLocked(clipIds)) toast(t('toast.selectClipFirst'));
    return;
  }
  updateClips(ids, (c) => {
    c.filter.id = filterId;
    if (c.filter.amount <= 0) c.filter.amount = 100;
  });
}

/** Moves the selected clips by whole frames when nothing is in the way. */
export function nudgeSelection(frames: number): void {
  const ids = new Set(editableSelection());
  if (ids.size === 0) return;
  const dt = frames * frameLen();
  const p = st().project;
  for (const tr of p.tracks) {
    for (const c of tr.clips) {
      if (!ids.has(c.id)) continue;
      const start = c.start + dt;
      if (start < -EPS) return;
      const blocked = tr.clips.some((o) => !ids.has(o.id) && o.start < start + c.duration - EPS && clipEnd(o) > start + EPS);
      if (blocked) return;
    }
  }
  edit((d) => {
    for (const tr of d.tracks) {
      for (const c of tr.clips) if (ids.has(c.id)) c.start = Math.max(0, snapToFrame(c.start + dt, fps()));
      tr.clips.sort((a, b) => a.start - b.start);
    }
  });
}

/** Selects every clip starting at/after `time` (one track or all unlocked tracks). */
export function selectForward(time: number, trackId?: string): string[] {
  const p = st().project;
  const ids = p.tracks
    .filter((tr) => !tr.locked && (!trackId || tr.id === trackId))
    .flatMap((tr) => tr.clips.filter((c) => clipEnd(c) > time + EPS && c.start >= time - frameLen()).map((c) => c.id));
  select(ids);
  return ids;
}

function clipUnderPlayhead(types: Clip['type'][]): { clip: Clip; track: Track } | null {
  const s = st();
  const t0 = s.playhead;
  const inside = (c: Clip) => types.includes(c.type) && t0 >= c.start && t0 < clipEnd(c);
  for (const id of s.selection) {
    const f = findClip(s.project, id);
    if (f && inside(f.clip) && !f.track.locked) return f;
  }
  // Otherwise the topmost video track wins.
  const video = tracksOfKind(s.project, 'video').reverse();
  for (const tr of [...video, ...tracksOfKind(s.project, 'audio')]) {
    if (tr.locked) continue;
    const c = tr.clips.find(inside);
    if (c) return { clip: c, track: tr };
  }
  return null;
}

/** The frame under the playhead as a still in the media bin, with the clip it came from. */
export interface FrozenFrame {
  clip: Clip;
  trackId: string;
  media: MediaAsset;
  still: MediaAsset;
  at: number;
}

/** Takes the frame of the video under the playhead as a still picture (nothing on the timeline changes yet). */
export async function grabFrozenFrame(): Promise<FrozenFrame | null> {
  const f = clipUnderPlayhead(['video']);
  if (!f) {
    toast(t('toast.noClipAtPlayhead'));
    return null;
  }
  const m = st().project.media.find((x) => x.id === f.clip.mediaId);
  if (!m) return null;
  const at = snapToFrame(st().playhead, fps());
  const sourceTime = Math.min(m.duration - 0.5 / fps(), sourceTimeAt(f.clip, at - f.clip.start));
  // A frame that cannot be read: the clip named, why in a few words; ffmpeg's lines to the console.
  const png = await api.extractFrame(m.path, Math.max(0, sourceTime)).catch((e: unknown) => {
    throw new Error(toolFailText(e, clipLabel(st().project, f.clip)));
  });
  const [still] = await importFiles([png], frozenName(f.clip));
  return still ? { clip: f.clip, trackId: f.track.id, media: m, still, at } : null;
}

/**
 * The frozen frame's name, «Freeze frame · name» (`what`: the cut-out's «Hero»): the clip as the timeline
 * shows it, not its file (a processed clip's file has a cache or work file name).
 */
function frozenName(clip: Clip, what: I18nKey = 'tool.freeze'): string {
  return `${t(what)} · ${clipLabel(st().project, clip)}`;
}

/** Sides of a picture (as the file stores it, before any flip). */
export interface PictureEdges {
  left: boolean;
  top: boolean;
  right: boolean;
  bottom: boolean;
}

/** A crop far below a pixel that still counts as a crop (paddedRect leaves a side open below 1e-6). */
const HAIR_CROP = 1e-4;

/**
 * The cut-out's crop: where the person runs into the edge of the frame, the outline would draw a line
 * along that edge, outside the picture (seen while the cut-out pops in). A hair of crop there closes
 * the side, so effects stop at it. `edges` are sides of the picture; a flipped clip shows them mirrored.
 */
export function heroCrop(crop: Crop, edges: PictureEdges, flipH: boolean, flipV: boolean): Crop {
  const out = { ...crop };
  const close = (side: keyof Crop) => (out[side] = Math.max(out[side], HAIR_CROP));
  if (edges.left) close(flipH ? 'right' : 'left');
  if (edges.right) close(flipH ? 'left' : 'right');
  if (edges.top) close(flipV ? 'bottom' : 'top');
  if (edges.bottom) close(flipV ? 'top' : 'bottom');
  return out;
}

/** A clip's colour grade, deep-copied: pasteAttributes' 'color' group without the key and the blend mode. */
function gradeOf(c: Clip): Pick<Clip, 'adjust' | 'filter' | 'lut' | 'wheels' | 'curves' | 'hsl'> {
  return structuredClone({ adjust: c.adjust, filter: c.filter, lut: c.lut, wheels: c.wheels, curves: c.curves, hsl: c.hsl });
}

/**
 * Puts a frozen frame into the timeline for `seconds`: later clips of its
 * track move right. With `hero` (the same frame with its background removed)
 * the frozen picture is dimmed and blurred, and the cut-out stands in front of
 * it on a track above, outlined and slowly coming closer. Both pictures keep the
 * clip's colour grade (correction, filter, LUT, curves, HSL, wheels), so they
 * match the footage before and after; only the frozen frame keeps the key and
 * the blend mode. `edges`: the sides of the picture the cut-out touches (see
 * heroCrop). One undo step.
 */
export function placeFrozenFrame(g: FrozenFrame, seconds: number, hero?: MediaAsset, edges?: PictureEdges): void {
  const src = g.clip;
  const freeze = makeClip('image', {
    name: frozenName(src),
    mediaId: g.still.id,
    start: g.at,
    duration: seconds,
    transform: structuredClone(src.transform),
    crop: structuredClone(src.crop),
    ...gradeOf(src),
    chroma: structuredClone(src.chroma),
    blend: src.blend,
    keyframes: {},
  });
  let front: Clip | null = null;
  if (hero) {
    freeze.adjust = { ...freeze.adjust, brightness: freeze.adjust.brightness - 22, saturation: freeze.adjust.saturation - 40, blur: Math.max(freeze.adjust.blur, 16) };
    const s = src.transform.scale;
    front = makeClip('image', {
      name: frozenName(src, 'ai.heroName'),
      mediaId: hero.id,
      start: g.at,
      duration: seconds,
      transform: structuredClone(src.transform),
      crop: structuredClone(src.crop),
      // Its own copy of the original grade (not the dimmed one above); no key, no blend: the matte is its alpha.
      ...gradeOf(src),
      keyframes: {
        scale: [
          { t: 0, v: s * 1.02, ease: 'easeOut' },
          { t: seconds, v: s * 1.09, ease: 'linear' },
        ],
      },
      animIn: { type: 'pop', duration: Math.min(0.35, seconds / 2) },
      effects: [{ id: uid(), type: 'fx.outline', enabled: true, params: {} }],
    });
    if (edges) front.crop = heroCrop(front.crop, edges, src.transform.flipH, src.transform.flipV);
  }
  edit((d) => {
    const tr = trackIn(d, g.trackId);
    if (!tr) return;
    // The linked sound gets the same pause, so it stays in sync after the frozen frame.
    insertGap(d, [tr.id], g.at, seconds, frameLen(), st().linking);
    insertClip(tr, freeze);
    if (!front) return;
    // The cut-out goes on a track above: the nearest one that is free here, or a new one.
    const videos = d.tracks.filter((x) => x.kind === 'video');
    const above = videos.slice(videos.findIndex((x) => x.id === tr.id) + 1).find((x) => !x.locked && isFree(x, g.at, g.at + seconds));
    insertClip(above ?? addTrackDraft(d, 'video'), front);
  });
  select([front ? front.id : freeze.id]);
}

/** Inserts a still of the current frame, pushing the rest of the track right. */
export async function freezeFrame(seconds = 3): Promise<void> {
  try {
    const g = await grabFrozenFrame();
    if (g) placeFrozenFrame(g, seconds);
  } catch (e) {
    toast(errText(e), 'error');
  }
}

/**
 * For a tool that asked a question or made a copy since it read `was` (its clips as they were then):
 * true, with a toast that says so, when one of them no longer plays what it played (cut, trimmed,
 * removed, given another file; with `trackId`, also moved: see stillPlays). The tool then stops
 * without swapping anything.
 */
export function clipsChanged(was: Clip[], tool: I18nKey, trackId?: string): boolean {
  const p = st().project;
  if (was.every((c) => stillPlays(p, c, trackId))) return false;
  toast(t('tool.clipChanged', { tool: t(tool) }), 'error');
  return true;
}

/**
 * True when `sound` (playing `file`) is the sound of the smooth `picture` (playing `copy`): played as
 * fast as the picture's recording (the copy has k frames for each frame of it) from the moment the
 * picture shows, as the copy's record maps it back (MediaAsset.smoothOf). That holds for the source
 * file as smoothSlowMotion handed it over and for a copy of the whole of it with the same timing
 * (Reduce noise), but not once the sound was reversed on its own (a copy of its stretch only, played
 * from 0). `source` is the record's file, when it is still in the media.
 */
function isSmoothSound(picture: Clip, copy: MediaAsset, sound: Clip, file: MediaAsset, source?: MediaAsset): boolean {
  const src = copy.smoothOf;
  const k = src ? src.k : smoothOf(picture);
  const paced = Math.abs(sound.speed * k - picture.speed) <= 1e-3 * picture.speed;
  // A copy without the record (made before copies kept it, or a reversed one): its sound came from a video file.
  if (!src) return file.hasVideo && paced;
  if (src.media === file.id) return true;
  const whole = !source || !(source.duration > 0) || Math.abs(file.duration - source.duration) <= Math.max(0.1, source.duration * 0.01);
  return paced && whole && Math.abs(sound.in - (src.from + picture.in / src.k)) <= 1e-3;
}

/**
 * The linked clip that plays a smooth clip's other half over the same stretch: the sound of a smooth
 * picture (smoothSlowMotion hands it to a linked audio clip on the copy's source file), or the picture
 * of that sound (see isSmoothSound). It plays another file than `clip`, so it is reversed from its own
 * file. Other sound linked to the picture (music, a voice-over) is not its sound and is left alone.
 */
function smoothHalves(p: Project, clip: Clip): { clip: Clip; media: MediaAsset }[] {
  const out: { clip: Clip; media: MediaAsset }[] = [];
  const mediaOf = (c: Clip) => p.media.find((x) => x.id === c.mediaId);
  for (const { clip: c } of partnersOf(p, clip)) {
    if ((c.type !== 'video' && c.type !== 'audio') || c.type === clip.type) continue;
    const [picture, sound] = clip.type === 'video' ? [clip, c] : [c, clip];
    if (smoothOf(picture) <= 1) continue;
    if (Math.abs(c.start - clip.start) > 1e-3 || Math.abs(c.duration - clip.duration) > 1e-3) continue;
    const copy = mediaOf(picture);
    const file = mediaOf(sound);
    const source = copy?.smoothOf && p.media.find((x) => x.id === copy.smoothOf?.media);
    if (!copy || !file || !isSmoothSound(picture, copy, sound, file, source || undefined)) continue;
    out.push({ clip: c, media: c === sound ? file : copy });
  }
  return out;
}

/** Replaces a clip's media with a reversed copy of the range it uses. */
export async function reverseClip(clipId: string): Promise<void> {
  const p = st().project;
  const f = findClip(p, clipId);
  if (!f || (f.clip.type !== 'video' && f.clip.type !== 'audio')) return;
  const m = p.media.find((x) => x.id === f.clip.mediaId);
  if (!m) return;
  // A linked partner playing the same part of the same file is reversed with it.
  const same = (c: Clip) =>
    c.mediaId === f.clip.mediaId && Math.abs(c.in - f.clip.in) < 1e-3 && Math.abs(c.duration * c.speed - f.clip.duration * f.clip.speed) < 1e-3;
  const ids = st().linking && m.hasAudio ? withPartners(p, [clipId]).filter((id) => { const g = findClip(p, id); return g && same(g.clip); }) : [clipId];
  // Each part gets its own reversed copy: the clip with its partners, and the other half of a smooth clip.
  const parts = [{ clip: f.clip, media: m, ids }];
  if (st().linking) for (const h of smoothHalves(p, f.clip)) if (!ids.includes(h.clip.id)) parts.push({ ...h, ids: [h.clip.id] });
  // Nothing on a locked track changes, nor the half of the pair that is: Reverse stops before it asks or
  // makes anything (as Boomerang and the dynamic tools leave locked tracks alone).
  if (parts.some((part) => part.ids.some((id) => findClip(p, id)?.track.locked))) {
    toast(t('dyn.clipLocked'), 'error');
    return;
  }
  // The reversed copy is opaque. Reversing only the sound of a transparent file is still fine.
  for (const part of parts) {
    if (part.ids.some((id) => findClip(p, id)?.clip.type === 'video') && !(await confirmTransparent(part.media, 'tool.reverse'))) return;
  }
  // The clips as read: the timeline stays editable while the copies are made (and a question was open).
  const was = parts.flatMap((part) => part.ids.map((id) => findClip(p, id)?.clip)).filter((c): c is Clip => !!c);
  if (clipsChanged(was, 'tool.reverse')) return;
  // Named as the timeline shows the clip: a copy's file name is a cache or work file name.
  toast(t('toast.reversing', { name: clipLabel(p, f.clip) }));
  try {
    const revs: MediaAsset[] = [];
    for (const part of parts) {
      const out = await api.reverseRange(part.media.path, part.clip.in, part.clip.duration * part.clip.speed, part.media.hasAudio, ...loadArg('copy'));
      // A copy that cannot be read is named as its clip would have been, not by its cache name.
      const [rev] = await importFiles([out], reversedName(clipLabel(p, part.clip)));
      if (!rev) return;
      revs.push(rev);
    }
    // A copy only fits the clips it was made for (the copies stay in the media, the import's own step).
    if (clipsChanged(was, 'tool.reverse')) return;
    // One step: every part is swapped, then the beat settings follow the copies.
    edit((d) => {
      parts.forEach((part, i) => {
        const set = new Set(part.ids);
        for (const tr of d.tracks) {
          for (const c of tr.clips) {
            if (!set.has(c.id)) continue;
            // Each clip keeps its own name (not the file's: a copy's is a cache name), tagged.
            c.name = reversedName(clipLabel(d, c));
            c.mediaId = revs[i].id;
            c.in = 0;
            // Played backwards, the speed curve runs backwards too.
            if (c.speedCurve) c.speedCurve = mirrorCurve(c.speedCurve);
          }
        }
      });
      parts.forEach((part, i) => carryBeatSettings(d, part.media.id, revs[i].id));
    });
    toast(t('toast.reversed'), 'success');
  } catch (e) {
    // The clip named, why in a few words; ffmpeg's lines to the console.
    toast(toolFailText(e, clipLabel(p, f.clip)), 'error');
  }
}

export function closeTrackGaps(trackId: string): void {
  edit((d) => {
    const tr = trackIn(d, trackId);
    if (tr) closeGaps(tr);
  });
}

// ---------------------------------------------------------------------------
// Tracks and markers

export function addTrack(kind: TrackKind): void {
  edit((d) => {
    addTrackDraft(d, kind);
  });
}

export function removeTrack(trackId: string): void {
  const p = st().project;
  const tr = findTrack(p, trackId);
  if (!tr) return;
  if (tracksOfKind(p, tr.kind).length <= 1) return;
  edit((d) => {
    d.tracks = d.tracks.filter((x) => x.id !== trackId);
  });
}

export function setTrackFlag(trackId: string, flag: 'muted' | 'hidden' | 'locked' | 'solo', value: boolean): void {
  edit((d) => {
    const tr = trackIn(d, trackId);
    if (tr) tr[flag] = value;
  });
}

export function renameTrack(trackId: string, name: string): void {
  edit((d) => {
    const tr = trackIn(d, trackId);
    if (tr && name.trim()) tr.name = name.trim();
  });
}

export function addMarker(time = st().playhead): void {
  const tt = snapToFrame(time, fps());
  if (st().project.markers.some((m) => Math.abs(m.time - tt) < EPS)) return;
  edit((d) => {
    d.markers.push({ id: uid(), time: tt, label: '', color: '#ffb300' });
    d.markers.sort((a, b) => a.time - b.time);
  });
}

/** Sets the in (I) or out (O) mark at the playhead; an inverted range is fixed up. */
export function setMark(which: 'in' | 'out', time = st().playhead): void {
  const tt = snapToFrame(time, fps());
  edit((d) => {
    if (which === 'in') d.markIn = tt;
    else d.markOut = tt;
    if (d.markIn != null && d.markOut != null && d.markOut <= d.markIn) {
      if (which === 'in') d.markOut = null;
      else d.markIn = null;
    }
  });
}

export function clearMarks(): void {
  edit((d) => {
    d.markIn = null;
    d.markOut = null;
  });
}

/** The marked range, completed with the project bounds when one mark is missing. */
export function markedRange(): { start: number; end: number } | null {
  const p = st().project;
  if (p.markIn == null && p.markOut == null) return null;
  const end = p.markOut ?? projectDuration(p);
  const start = p.markIn ?? 0;
  return end > start ? { start, end } : null;
}

export function updateMarker(id: string, patch: Partial<Omit<Marker, 'id'>>): void {
  edit((d) => {
    const m = d.markers.find((x) => x.id === id);
    if (m) Object.assign(m, patch);
    d.markers.sort((a, b) => a.time - b.time);
  });
}

export async function renameMarker(id: string): Promise<void> {
  const m = st().project.markers.find((x) => x.id === id);
  if (!m) return;
  const label = await askText({ title: t('marker.rename'), value: m.label, placeholder: t('marker.placeholder'), ok: t('common.ok'), cancel: t('common.cancel') });
  if (label !== null) updateMarker(id, { label: label.trim() });
}

export function removeMarker(id: string): void {
  edit((d) => {
    d.markers = d.markers.filter((m) => m.id !== id);
  });
}

/** Overwrites [start, end) on a track (used by drag & drop moves). */
export function clearTrackRange(d: Draft<Project>, trackId: string, start: number, end: number, exclude: Set<string>): void {
  const tr = trackIn(d, trackId);
  if (tr) clearRange(tr, start, end, exclude);
}

// ---------------------------------------------------------------------------
// Navigation helpers

export function editPoints(): number[] {
  const p = st().project;
  const set = new Set<number>([0]);
  for (const tr of p.tracks) for (const c of tr.clips) {
    set.add(Math.round(c.start * 1000) / 1000);
    set.add(Math.round(clipEnd(c) * 1000) / 1000);
  }
  for (const m of p.markers) set.add(Math.round(m.time * 1000) / 1000);
  return [...set].sort((a, b) => a - b);
}

export function setLeftTab(tab: LeftTab): void {
  useEditor.setState({ leftTab: tab });
}

export function zoomBy(factor: number): void {
  useEditor.setState((s) => ({ pxPerSec: clamp(s.pxPerSec * factor, 2, 1200) }));
}

export function zoomToFit(viewportWidth: number): void {
  const dur = Math.max(5, projectDuration(st().project));
  useEditor.setState({ pxPerSec: clamp((viewportWidth - 40) / dur, 2, 1200) });
}

// ---------------------------------------------------------------------------
// Project files

function closePrompt() {
  return { message: t('close.message'), detail: t('close.detail'), cancel: t('close.cancel'), discard: t('close.discard') };
}

export function syncDirtyFlag(): void {
  api.setDirty(isDirty(), closePrompt());
}

/** Save / don't save / cancel for unsaved changes; true when it is fine to continue. */
export async function confirmDiscard(): Promise<boolean> {
  if (!isDirty()) return true;
  const choice = await ask({
    title: t('prompt.saveTitle', { name: st().project.name }),
    message: t('prompt.saveText'),
    icon: 'warning',
    buttons: [
      { id: 'cancel', label: t('common.cancel') },
      { id: 'discard', label: t('prompt.dontSave'), kind: 'danger' },
      { id: 'save', label: t('prompt.save'), kind: 'primary' },
    ],
    cancelId: 'cancel',
  });
  if (choice === 'save') return saveProject();
  return choice === 'discard';
}

/** Window close requested by the system while there are unsaved changes. */
export async function handleCloseRequest(): Promise<void> {
  if (await confirmDiscard()) api.closeNow();
}

/** An empty project in the user's default format for new projects. */
export function freshProject(name = t('top.untitled')): Project {
  const prefs = usePrefs.getState();
  const p = createProject(name);
  const m = /^(\d+)x(\d+)$/.exec(prefs.newProjectFormat);
  if (m) p.settings = { ...p.settings, width: Number(m[1]), height: Number(m[2]), fps: prefs.newProjectFps };
  else p.autoFormat = true;
  return p;
}

/** File → New: asks for the format first. */
export async function newProject(): Promise<void> {
  if (!(await confirmDiscard())) return;
  openDialog('newProject');
}

/** Creates the project chosen in the New project window ('auto' or 'WxH'). */
export function createNewProject(name: string, format: string, fps: number): void {
  setPrefs({ newProjectFormat: format, newProjectFps: fps });
  clearWaveforms();
  loadProject(freshProject(name.trim() || t('top.untitled')), null);
}

/** The frame rates offered for a new project (any other is set in the project settings). */
export const NEW_PROJECT_FPS = [24, 25, 30, 50, 60];

/**
 * Gives the open project a shape: 'WxH' at the user's frame rate for new projects, or 'auto' (the first video
 * decides). One undo step; the files already added stay, and so does the user's default for new projects.
 * Nothing changes when the project has this shape already, whatever its frame rate.
 */
export function setProjectShape(format: string): void {
  const s = st();
  const p = s.project;
  const m = /^(\d+)x(\d+)$/.exec(format);
  if (!m && format !== 'auto') return;
  const width = m ? Number(m[1]) : 0;
  const height = m ? Number(m[2]) : 0;
  if (m ? !p.autoFormat && p.settings.width === width && p.settings.height === height : p.autoFormat) return;
  // Choosing a shape for an untouched project is no work to lose: it stays clean, so that closing it or opening
  // another one asks nothing. A project with a file or with changes counts the shape as a change, like any edit.
  const untouched = !isDirty(s) && s.filePath === null;
  const { newProjectFps } = usePrefs.getState();
  edit((d) => {
    if (m) {
      d.settings.width = width;
      d.settings.height = height;
      d.settings.fps = NEW_PROJECT_FPS.includes(newProjectFps) ? newProjectFps : 30;
      delete d.autoFormat;
      return;
    }
    const start = createProject().settings;
    d.settings.width = start.width;
    d.settings.height = start.height;
    d.settings.fps = start.fps;
    d.autoFormat = true; // the last key, where a saved project has it
  });
  if (untouched) useEditor.setState({ savedProject: st().project });
}

export async function openProjectFile(path?: string): Promise<void> {
  if (!(await confirmDiscard())) return;
  const file = path ?? (await api.openProjectDialog());
  if (!file) return;
  if (!(await api.exists(file))) {
    forgetRecent(file);
    toast(t('toast.openFailed', { err: file }), 'error');
    return;
  }
  try {
    const text = await api.readText(file);
    const project = normalizeProject(JSON.parse(text));
    clearWaveforms();
    registerProjectFx(project);
    loadProject(project, file);
    rememberRecent(file, project.name);
    for (const m of project.media) void analyzeMedia(m);
    // Live recordings 0.4.1 kept without a duration are pointed at their indexed copies once those are ready.
    void repairLiveMedia(project);
  } catch (e) {
    toast(t('toast.openFailed', { err: errText(e) }), 'error');
  }
}

export async function saveProject(saveAs = false): Promise<boolean> {
  commitPreview();
  const s = st();
  let file = s.filePath;
  if (!file || saveAs) {
    const base = (s.project.name || t('top.untitled')).replace(/[\\/:*?"<>|]/g, '_');
    file = await api.saveFileDialog(`${base}.vrproj`, [{ name: `${APP_NAME} project`, extensions: ['vrproj'] }]);
    if (!file) return false;
  }
  try {
    await api.writeText(file, JSON.stringify(withEmbeddedFx(s.project), null, 1), true);
    markSaved(file);
    rememberRecent(file, s.project.name);
    clearAutosave();
    toast(t('toast.saved'), 'success');
    return true;
  } catch (e) {
    toast(t('toast.saveFailed', { err: errText(e) }), 'error');
    return false;
  }
}

export function openDialog(dialog: DialogKind): void {
  useEditor.setState({ dialog });
}
