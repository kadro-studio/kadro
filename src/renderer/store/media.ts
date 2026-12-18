// Importing media and preparing it for editing: probing, thumbnails,
// filmstrips, waveforms and (when Chromium can't play a file) proxies.
import { api } from '../api';
import { mediaUrl, type MediaProbe } from '../../shared/api';
import { emptySlot, findClip, mediaMap, uid } from '../core/project';
import { clipHasAudio } from '../core/scene';
import type { MediaAsset, MediaRuntime, Project } from '../core/types';
import { getWaveform, setWaveform } from '../engine/waveforms';
import { t, type I18nKey } from '../i18n';
import { musicWithoutBeats, projectUsesBeat } from './beats';
import { edit, setRuntime, toast, useEditor } from './editor';
import { usePrefs } from './prefs';
import { readFailReason } from './readFail';
import { installMods } from './mods';
import { addUserFonts } from './userFonts';
import { installDroppedItems } from './workshop';
import { ask, confirmAction } from './prompt';

const FONT_FILE = /\.(ttf|otf|woff2?)$/i;
const ITEM_FILE = /\.(kadroitem|cube)$/i;
const PLAYABLE_VIDEO = new Set(['h264', 'vp8', 'vp9', 'av1', 'theora']);
const PLAYABLE_AUDIO = new Set(['aac', 'mp3', 'opus', 'vorbis', 'flac', 'pcm_s16le', 'pcm_s24le', 'pcm_s32le', 'pcm_f32le', 'pcm_u8']);

function samePath(a: string, b: string): boolean {
  return a.replace(/\\/g, '/').toLowerCase() === b.replace(/\\/g, '/').toLowerCase();
}

/** The message of the error for a path the main process does not open: not a file of this computer (main/paths.ts NOT_LOCAL). */
const NOT_LOCAL = 'KADRO_NOT_LOCAL_FILE';

function errText(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  const text = msg.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  return text.includes(NOT_LOCAL) ? text.split(NOT_LOCAL).join(t('media.notLocal')) : text;
}

function testPlayback(url: string, kind: MediaAsset['kind']): Promise<boolean> {
  return new Promise((resolve) => {
    if (kind === 'image') {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => resolve(img.naturalWidth > 0);
      img.onerror = () => resolve(false);
      img.src = url;
      return;
    }
    const el = document.createElement(kind === 'audio' ? 'audio' : 'video');
    el.muted = true;
    el.preload = 'auto';
    el.crossOrigin = 'anonymous';
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      el.removeAttribute('src');
      el.load();
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), 10000);
    el.onloadeddata = () => done(kind === 'audio' || (el as HTMLVideoElement).videoWidth > 0);
    el.onerror = () => done(false);
    el.src = url;
  });
}

/** A media's file as the session knows it: another file saved at the same path (other bytes) is another key. */
const fileKey = (m: Pick<MediaAsset, 'path' | 'duration' | 'size'>): string => `${m.path}|${m.duration}|${m.size}`;

/** What ffprobe said about each file this session (null while it could not read it). */
const probes = new Map<string, Promise<MediaProbe | null>>();

/** ffprobe runs at most this many at once: a project opened again probes every file. */
const PROBES_AT_ONCE = 4;
let probing = 0;
const waitingProbes: (() => void)[] = [];

async function probeSlot<T>(job: () => Promise<T>): Promise<T> {
  if (probing < PROBES_AT_ONCE) probing++;
  else await new Promise<void>((go) => waitingProbes.push(go)); // a finished job hands its place over
  try {
    return await job();
  } finally {
    const next = waitingProbes.shift();
    if (next) next();
    else probing--;
  }
}

/**
 * The probe of a media's file when its analysis was given none (a project opened again, a cache
 * clear, a recovered autosave): read once per file and session. Null when ffprobe cannot read the
 * file; that is not kept, so the next analysis asks again, and playback alone decides meanwhile.
 */
function probeOf(asset: MediaAsset): Promise<MediaProbe | null> {
  const key = fileKey(asset);
  const known = probes.get(key);
  if (known) return known;
  const p: Promise<MediaProbe | null> = probeSlot(() => api.probe(asset.path)).catch(() => {
    if (probes.get(key) === p) probes.delete(key);
    return null;
  });
  probes.set(key, p);
  return p;
}

/**
 * True when the preview cannot play the file itself. The codecs decide first, also when the file was
 * not just probed (probeOf): Chromium plays the picture of H.264 (or HEVC, where it decodes it) with
 * AC-3, E-AC-3 or DTS sound and silently drops the sound, so playback alone would pass it.
 */
async function needsProxy(asset: MediaAsset, given: MediaProbe | null): Promise<boolean> {
  const info = given ?? (asset.kind === 'image' ? null : await probeOf(asset));
  if (info) {
    if (asset.kind === 'video' && info.videoCodec && !PLAYABLE_VIDEO.has(info.videoCodec)) return true;
    if (asset.kind !== 'image' && info.hasAudio && info.audioCodec && !PLAYABLE_AUDIO.has(info.audioCodec)) return true;
  }
  return !(await testPlayback(mediaUrl(asset.path), asset.kind));
}

/** The latest analysis of each media: one started later (a relink, a cache clear) wins over one still running. */
const analyses = new Map<string, object>();

type FileId = Pick<MediaAsset, 'path' | 'duration' | 'size'>;

/**
 * The file each media's session data (proxy, thumbnail, filmstrip, waveform) was made from: the file of
 * its latest analysis. A relink, a slot filled again, or undo or redo of either points the media at
 * another file (followFiles analyses it then).
 */
const madeFrom = new Map<string, FileId>();

/** The same file, or the same bytes found at another path (moved, renamed, copied: sameFile). */
const sameSource = (a: FileId, b: FileId): boolean => fileKey(a) === fileKey(b) || sameFile(a, b);

/** True unless the project's entry of the media points at another path (a media not in the project counts as pointing at it). */
function pointsAt(asset: MediaAsset): boolean {
  const m = useEditor.getState().project.media.find((x) => x.id === asset.id);
  return !m || m.path === asset.path;
}

/**
 * Drops what was made from a media's file, with `patch`: its proxy, thumbnail, filmstrip and waveform
 * peaks (an empty list draws no wave and reads as silence, as for a file without sound).
 */
function dropMade(mediaId: string, patch: Partial<MediaRuntime> = {}): void {
  setRuntime(mediaId, { proxyPath: null, proxyRequired: false, thumb: null, filmstrip: null, hasWaveform: false, ...patch });
  if (getWaveform(mediaId)?.length) {
    setWaveform(mediaId, new Uint8Array(0));
    useEditor.setState((s) => ({ waveVersion: s.waveVersion + 1 }));
  }
}

/** Builds session-only data for a media asset. Safe to call again (results are cached on disk). */
export async function analyzeMedia(asset: MediaAsset, info: MediaProbe | null = null): Promise<void> {
  const run = {};
  analyses.set(asset.id, run);
  // What this analysis finds is kept unless a later analysis of the media has started meanwhile, or the
  // media points at another file by then (undo, redo: followFiles analyses that one).
  const current = () => analyses.get(asset.id) === run && pointsAt(asset);
  const put = (patch: Partial<MediaRuntime>) => {
    if (current()) setRuntime(asset.id, patch);
  };
  // What the old file left does not show another one (the same bytes at another path keep it meanwhile).
  const was = madeFrom.get(asset.id);
  madeFrom.set(asset.id, { path: asset.path, duration: asset.duration, size: asset.size });
  if (was && !sameSource(was, asset)) dropMade(asset.id);
  if (info) probes.set(fileKey(asset), Promise.resolve(info));
  // A new file in the media (import, relink, slot filled, project opened) gets a fresh beat search.
  if (emptySlot(asset)) {
    setRuntime(asset.id, { status: 'ready', error: null, beatError: null });
    return;
  }
  setRuntime(asset.id, { status: 'pending', error: null, beatError: null });
  if (!(await api.exists(asset.path))) {
    // What was made from the file goes with it: the preview, the timeline and the tools that read the wave
    // (Duck under voice) treat it as gone, as the Media panel and export do (a proxy left in the cache would
    // keep it playing).
    if (current()) dropMade(asset.id, { status: 'missing' });
    return;
  }
  const thumbP = api.thumbnail(asset.path, asset.kind, asset.duration).then((thumb) => put({ thumb }));
  const stripP =
    asset.kind === 'video'
      ? api.filmstrip(asset.path, asset.width, asset.height, asset.duration).then((filmstrip) => put({ filmstrip }))
      : Promise.resolve();
  const waveP = asset.hasAudio
    ? api.waveform(asset.path).then((data) => {
        if (data && current()) {
          setWaveform(asset.id, data);
          setRuntime(asset.id, { hasWaveform: true });
          useEditor.setState((s) => ({ waveVersion: s.waveVersion + 1 }));
        }
      })
    : Promise.resolve();

  try {
    if (await needsProxy(asset, info)) {
      put({ status: 'proxying', progress: 0, proxyRequired: true });
      const proxyPath = await api.proxy(asset.path, asset.kind, asset.duration);
      put({ proxyPath, status: 'ready', progress: 1 });
    } else if (current()) {
      // A proxy the media got because the preview could not play its file is not one the user chose to
      // edit with: once the file plays, it goes.
      const required = useEditor.getState().runtime[asset.id]?.proxyRequired;
      setRuntime(asset.id, { status: 'ready', proxyRequired: false, ...(required ? { proxyPath: null } : {}) });
      if (wantsEditingProxy(asset)) void createEditingProxy(asset.id);
    }
  } catch (e) {
    if (current()) {
      setRuntime(asset.id, { status: 'error', error: errText(e) });
      toast(t('toast.proxyFailed', { name: asset.name, err: readFailReason(e, `could not prepare ${asset.name} for preview`) }), 'error');
    }
  }
  await Promise.allSettled([thumbP, stripP, waveP]);
}

/** Media above 1080p decodes too slowly for smooth multi-track preview. */
export function isHeavy(m: MediaAsset): boolean {
  return m.kind === 'video' && Math.max(m.width, m.height) > 1920;
}

/** With auto proxies on, the analysis of a heavy video the preview plays as it is asks for its editing proxy. */
function wantsEditingProxy(m: MediaAsset): boolean {
  const rt = useEditor.getState().runtime[m.id];
  return usePrefs.getState().autoProxy && isHeavy(m) && rt?.status === 'ready' && !rt.proxyRequired && !rt.proxyPath;
}

/** Kadro's own background removal: work/<stamp>-<name>-nobg.webm (ai/tasks.ts removeBackground). */
const REMOVED_BACKGROUND = /[\\/]work[\\/][0-9a-z]+-[^\\/]*-nobg\.webm$/i;

/** Whether a GIF's frames let something show through (main looks, once per version of the file); no when it cannot tell. */
async function gifSeesThrough(path: string): Promise<boolean> {
  try {
    return (await api.seesThrough(path)) === true;
  } catch {
    return false;
  }
}

/**
 * Smooth slow motion, stabilise, reverse and boomerang bake an opaque H.264 copy, so a transparent
 * clip would lose its transparency (and a removed background would show again): they ask first.
 * Many files merely carry an alpha plane and are opaque (ProRes 4444, QuickTime Animation), so the
 * tool is not refused. probe() flags every GIF (its decoder always gives BGRA) and most GIFs are
 * opaque, so a GIF is asked about only when its frames really let something show through: the
 * preview and the export show it transparent. Resolves true when the tool may go on.
 */
export async function confirmTransparent(m: MediaAsset, tool: I18nKey): Promise<boolean> {
  if (!m.hasAlpha) return true;
  if (/\.gif$/i.test(m.path) && !(await gifSeesThrough(m.path))) return true;
  const name = t(tool);
  const answer = await ask({
    title: t('alpha.title'),
    message: t(REMOVED_BACKGROUND.test(m.path) ? 'alpha.askRemoved' : 'alpha.ask', { tool: name }),
    icon: 'warning',
    buttons: [
      { id: 'cancel', label: t('common.cancel') },
      { id: 'go', label: t('alpha.continue'), kind: 'primary' },
    ],
    cancelId: 'cancel',
    // The question may come up while the keyboard is in use (Ctrl+R, Space to play): Space and
    // Enter press «Cancel»; only a click on «Continue» loses the transparency (AC2-tools#1).
    focus: 'cancel',
  });
  return answer === 'go';
}

/**
 * Builds a 1080p proxy in the background. The original stays usable meanwhile;
 * preview switches over when it is ready, export keeps using the original.
 */
export async function createEditingProxy(mediaId: string): Promise<void> {
  const m = useEditor.getState().project.media.find((x) => x.id === mediaId);
  const rt = useEditor.getState().runtime[mediaId];
  if (!m || m.kind !== 'video' || rt?.optimizing || rt?.proxyPath) return;
  setRuntime(mediaId, { optimizing: true, progress: 0 });
  try {
    const proxyPath = await api.proxy(m.path, m.kind, m.duration);
    // Found missing or pointed at another file meanwhile: this proxy does not show the media any more
    // (the same bytes moved elsewhere it still does).
    const s = useEditor.getState();
    const now = s.project.media.find((x) => x.id === mediaId);
    const still = !!now && sameSource(m, now) && s.runtime[mediaId]?.status !== 'missing';
    setRuntime(mediaId, still ? { proxyPath, optimizing: false, progress: 1 } : { optimizing: false });
  } catch (e) {
    setRuntime(mediaId, { optimizing: false });
    toast(t('toast.proxyFailed', { name: m.name, err: readFailReason(e, `could not prepare ${m.name} for preview`) }), 'error');
  }
  // Pointed at another file meanwhile: its analysis asked for that file's editing proxy while this one was
  // being made (one job at a time), so it is made now.
  const now = useEditor.getState().project.media.find((x) => x.id === mediaId);
  if (now && !sameSource(m, now) && wantsEditingProxy(now)) void createEditingProxy(mediaId);
}

/** Drops an editing proxy so preview plays the original again. */
export function removeEditingProxy(mediaId: string): void {
  const rt = useEditor.getState().runtime[mediaId];
  if (rt && !rt.proxyRequired) setRuntime(mediaId, { proxyPath: null });
}

export function assetFromProbe(info: MediaProbe, path: string): MediaAsset {
  return {
    id: uid(),
    name: info.name,
    path,
    kind: info.kind,
    duration: info.duration,
    width: info.width,
    height: info.height,
    fps: info.fps,
    hasAudio: info.hasAudio,
    hasVideo: info.hasVideo,
    size: info.size,
    colorSpace: info.colorSpace,
    hasAlpha: info.hasAlpha,
  };
}

/**
 * Imports files into the project; returns the assets (existing ones are reused). `shownAs`: the name a
 * failure names the file by, for the copy a tool made (its cache or work file name means nothing to the user).
 */
export async function importFiles(allPaths: string[], shownAs?: string): Promise<MediaAsset[]> {
  // Mod files dropped anywhere are installed rather than imported as media.
  const modPaths = allPaths.filter((p) => p.toLowerCase().endsWith('.vrmod'));
  if (modPaths.length) void installMods(modPaths);
  // So are font files: they become available in the font picker.
  const fontPaths = allPaths.filter((p) => FONT_FILE.test(p));
  if (fontPaths.length) void addUserFonts(fontPaths);
  // Workshop files: filters, title styles and themes (.kadroitem) and LUTs (.cube).
  const itemPaths = allPaths.filter((p) => ITEM_FILE.test(p));
  if (itemPaths.length) void installDroppedItems(itemPaths);
  const paths = allPaths.filter((p) => !p.toLowerCase().endsWith('.vrmod') && !FONT_FILE.test(p) && !ITEM_FILE.test(p));
  const result: MediaAsset[] = [];
  for (const path of paths) {
    const existing = useEditor.getState().project.media.find((m) => samePath(m.path, path));
    if (existing) {
      result.push(existing);
      continue;
    }
    try {
      const info = await api.probe(path);
      const asset = assetFromProbe(info, path);
      edit((d) => {
        d.media.push(asset);
      });
      result.push(asset);
      void analyzeMedia(asset, info);
    } catch (e) {
      const name = shownAs || (path.split(/[\\/]/).pop() ?? path);
      toast(t('toast.importFailed', { name, err: readFailReason(e, `could not import ${name}`) }), 'error');
    }
  }
  return result;
}

export async function importViaDialog(): Promise<MediaAsset[]> {
  const paths = await api.openMediaDialog();
  if (paths.length === 0) return [];
  return importFiles(paths);
}

/**
 * The picked file is evidently the one the media had (moved, renamed, copied): same length and
 * byte count. Another recording, a re-encode or edited tags change the size. Two uncompressed
 * files of one format and length share a size whatever they hold (residual; 'Find again' repairs it).
 */
function sameFile(old: Pick<MediaAsset, 'size' | 'duration'>, now: Pick<MediaAsset, 'size' | 'duration'>): boolean {
  return old.size > 0 && now.size === old.size && Math.abs(old.duration - now.duration) < 0.05;
}

/**
 * The toast of a relink that dropped the old file's beats. The background search (store/beats.ts
 * watchBeats) finds the new file's beat on its own when something follows the beat and the file is music
 * on the timeline that may still get a grid. Otherwise the toast names the step, but only when a clip on
 * the timeline gives the new file's sound: that clip's Beat section offers "Find the beat".
 */
function otherFileText(p: Project, m: MediaAsset): string {
  const media = mediaMap(p);
  const onItsOwn = projectUsesBeat(p) && musicWithoutBeats(p).some((c) => c.mediaId === m.id);
  const sound = p.tracks.some((tr) => tr.clips.some((c) => c.mediaId === m.id && clipHasAudio(c, media)));
  return t(!onItsOwn && sound ? 'beat.otherFileFind' : 'beat.otherFile', { name: m.name });
}

export async function relinkMedia(mediaId: string): Promise<void> {
  const paths = await api.openMediaDialog();
  if (paths.length === 0) return;
  try {
    const info = await api.probe(paths[0]);
    const updated: MediaAsset = { ...assetFromProbe(info, paths[0]), id: mediaId };
    const old = useEditor.getState().project.media.find((x) => x.id === mediaId);
    // Beats set for a file (found, halved, shifted) fit only that file, and so do the record of where a
    // smooth slow-motion copy's frames come from and a library song's credit: the same recording found
    // again keeps them, another file starts afresh. The user's removal of the beat and a template slot are
    // about the media, whatever file it points at: the removal stays until "Find the beat" (or undo), and
    // the slot keeps its number and name, so it can still be filled again.
    if (old && sameFile(old, updated)) {
      if (old.beats) updated.beats = old.beats;
      if (old.smoothOf) updated.smoothOf = old.smoothOf;
      if (old.credit) updated.credit = old.credit;
    }
    if (old?.beatsOff && !updated.beats) updated.beatsOff = true; // never both: a grid wins, as in normalizeProject
    if (old?.slot) {
      updated.slot = old.slot;
      updated.name = `${old.name.split(' · ')[0]} · ${updated.name}`; // as fillSlot names it
    }
    edit((d) => {
      const i = d.media.findIndex((x) => x.id === mediaId);
      if (i >= 0) d.media[i] = updated;
    });
    if (old?.beats && !updated.beats) toast(otherFileText(useEditor.getState().project, updated));
    // The analysis drops what was made from the old file unless the same bytes were found again.
    await analyzeMedia(updated, info);
  } catch (e) {
    toast(t('toast.importFailed', { name: paths[0], err: readFailReason(e, `could not import ${paths[0]}`) }), 'error');
  }
}

export async function removeMedia(mediaId: string): Promise<void> {
  const p = useEditor.getState().project;
  const used = p.tracks.reduce((n, tr) => n + tr.clips.filter((c) => c.mediaId === mediaId).length, 0);
  if (used > 0) {
    const ok = await confirmAction({ title: t('prompt.removeTitle'), message: t('media.removeUsed', { n: used }), confirm: t('prompt.remove'), cancel: t('common.cancel'), danger: true });
    if (!ok) return;
  }
  edit((d) => {
    d.media = d.media.filter((m) => m.id !== mediaId);
    for (const tr of d.tracks) tr.clips = tr.clips.filter((c) => c.mediaId !== mediaId);
  });
  useEditor.setState((s) => ({ selection: s.selection.filter((id) => findClip(s.project, id)) }));
}

/**
 * Undo and redo put a media's other file back without analysing it: the media would keep the session data
 * of the file it pointed at before (that file's proxy in the preview, or no proxy where the preview cannot
 * play this one). After a change of the media, once the change's own code has run (a relink or a slot
 * fill analyses its new file right after its edit), a media whose file is not the one of its latest
 * analysis is analysed again. The probe and what was made from the file are cached, so this is quick.
 */
export function followFiles(): () => void {
  let queued = false;
  return useEditor.subscribe((s, prev) => {
    if (queued || s.project.media === prev.project.media) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      for (const m of useEditor.getState().project.media) {
        const was = madeFrom.get(m.id);
        if (was && fileKey(was) !== fileKey(m)) void analyzeMedia(m);
      }
    });
  });
}

/**
 * Keeps the media's session data in step while the app runs (App.tsx starts it once): the progress of
 * proxy jobs, and a new analysis when undo or redo points a media at another file (followFiles).
 */
export function startProxyProgressListener(): () => void {
  const stopFiles = followFiles();
  const stopProgress = api.onProxyProgress((path, progress) => {
    const s = useEditor.getState();
    for (const m of s.project.media) {
      const rt = s.runtime[m.id];
      if (samePath(m.path, path) && (rt?.status === 'proxying' || rt?.optimizing)) setRuntime(m.id, { progress });
    }
  });
  return () => {
    stopProgress();
    stopFiles();
  };
}

export { errText };
