// Project templates (as in CapCut): a finished edit whose media are numbered
// slots. Starting from a template opens it as a new project; the user then puts
// their own clips into the slots and keeps the effects, transitions and titles.
//
// A template is a .kadroitem file { format, app, kind: 'template', name, data }
// where data = { project, luts }: the project carries its mod definitions, and
// the .cube text of every LUT it uses, since paths mean nothing on another computer.
import { create } from 'zustand';
import { APP_NAME } from '../../shared/brand';
import { api } from '../api';
import { trimEndTo, trimStartTo } from '../core/edit';
import { clipEnd, emptySlot, mediaMap, normalizeProject, projectDuration } from '../core/project';
import { localAtSource, smoothOf } from '../core/speed';
import type { Clip, MediaAsset, Project, SmoothSource } from '../core/types';
import { clearWaveforms } from '../engine/waveforms';
import { t } from '../i18n';
import { confirmDiscard, openDialog } from './actions';
import { edit, loadProject, toast, useEditor } from './editor';
import { registerProjectFx, withEmbeddedFx } from './fxProject';
import { reloadLuts } from './luts';
import { analyzeMedia, assetFromFile, errText, fileToEdit, type FileToEdit } from './media';
import { readFailReason } from './readFail';
import { confirmAction } from './prompt';

export interface TemplateLut {
  /** Key the template's clips use as their LUT path. */
  path: string;
  name: string;
  cube: string;
}

export interface TemplateData {
  project: Project;
  luts: TemplateLut[];
}

export interface TemplateEntry {
  file: string;
  path: string;
  name: string;
  data: TemplateData;
  slots: number;
  duration: number;
  /** Comes with the app (cannot be deleted). */
  builtin?: boolean;
}

export const useTemplates = create<{ list: TemplateEntry[] }>(() => ({ list: [] }));

/** Unfilled and filled slots of a project, in fill order. */
export function projectSlots(p: Project): MediaAsset[] {
  return p.media.filter((m) => m.slot).sort((a, b) => a.slot!.index - b.slot!.index);
}

function slotName(kind: MediaAsset['kind'], n: number): string {
  return t(kind === 'audio' ? 'tpl.slotAudio' : 'tpl.slotClip', { n });
}

/**
 * Where the frames of a smooth slow-motion copy come from (MediaAsset.smoothOf), when that file is in the
 * project and is no such copy itself: moment t of media `id` shows moment `from + t / k` of it. A copy of
 * a copy records the first one's source, so one step is enough; anything else gives null.
 */
function smoothSource(media: Map<string, MediaAsset>, id: string): SmoothSource | null {
  const s = media.get(id)?.smoothOf;
  const source = s && s.media !== id ? media.get(s.media) : undefined;
  return s && source && !source.smoothOf ? s : null;
}

/** Turns a project into template data: used media become slots, the rest is kept. */
export async function makeTemplateData(source: Project): Promise<TemplateData> {
  const p = structuredClone(withEmbeddedFx(source));
  const { width: W, height: H } = p.settings;
  // A slot will hold ordinary footage. A clip that plays a smooth copy plays its source file instead, the
  // same moments at the speed they have there, so the picture shares that file's slot with its own sound
  // (smoothSlowMotion leaves the sound on the source). A smoothed clip whose file keeps no such record (a
  // copy another tool made of the copy) gets the speed and offset it has in its original, in a slot of its own.
  const media = mediaMap(p);
  for (const tr of p.tracks) {
    for (const c of tr.clips) {
      const src = c.mediaId ? smoothSource(media, c.mediaId) : null;
      if (src) {
        c.mediaId = src.media;
        c.in = src.from + c.in / src.k;
        c.speed /= src.k;
      } else {
        const k = smoothOf(c);
        if (k !== 1) {
          c.speed /= k;
          c.in /= k;
        }
      }
      delete c.smoothFactor;
    }
  }
  // Slots are numbered by first use: pictures first, then sound.
  const firstUse = new Map<string, number>();
  const earliest = new Map<string, number>();
  for (const tr of p.tracks) {
    for (const c of tr.clips) {
      if (!c.mediaId) continue;
      firstUse.set(c.mediaId, Math.min(firstUse.get(c.mediaId) ?? Infinity, c.start));
      earliest.set(c.mediaId, Math.min(earliest.get(c.mediaId) ?? Infinity, c.in));
    }
  }
  // The author's offsets point into their own footage: the slot starts where they first used it,
  // and pieces of one clip (a speed ramp, a cut) keep their places relative to each other.
  const need = new Map<string, number>();
  for (const tr of p.tracks) {
    for (const c of tr.clips) {
      if (!c.mediaId) continue;
      c.in = Math.max(0, c.in - earliest.get(c.mediaId)!);
      need.set(c.mediaId, Math.max(need.get(c.mediaId) ?? 0, c.in + c.duration * c.speed));
    }
  }
  const used = p.media.filter((m) => firstUse.has(m.id));
  used.sort((a, b) => Number(a.kind === 'audio') - Number(b.kind === 'audio') || firstUse.get(a.id)! - firstUse.get(b.id)!);
  p.media = used.map((m, i): MediaAsset => {
    const visual = m.kind !== 'audio';
    return {
      id: m.id,
      name: slotName(m.kind, i + 1),
      path: '',
      kind: m.kind,
      duration: Math.max(0.1, need.get(m.id) ?? m.duration),
      width: visual ? m.width || W : 0,
      height: visual ? m.height || H : 0,
      fps: m.fps,
      hasAudio: false,
      hasVideo: visual,
      size: 0,
      slot: { index: i + 1 },
    };
  });

  // Clip names come from the author's file names: they become the slot names.
  const names = new Map(p.media.map((m) => [m.id, m.name]));
  for (const tr of p.tracks) for (const c of tr.clips) if (c.mediaId && names.has(c.mediaId)) c.name = names.get(c.mediaId)!;
  // Media that no clip uses is dropped above; so are clips pointing at missing media.
  for (const tr of p.tracks) tr.clips = tr.clips.filter((c) => !c.mediaId || names.has(c.mediaId));

  const luts: TemplateLut[] = [];
  const lutPaths = new Set(p.tracks.flatMap((tr) => tr.clips.flatMap((c) => (c.lut ? [c.lut.path] : []))));
  const keys = new Map<string, string>();
  for (const path of lutPaths) {
    const cube = await api.readText(path).catch(() => null);
    const clip = p.tracks.flatMap((tr) => tr.clips).find((c) => c.lut?.path === path);
    if (!cube || !/LUT_3D_SIZE/i.test(cube)) continue;
    // The author's path is replaced by a key: it only links clips to the LUT text.
    const key = `lut-${luts.length + 1}`;
    keys.set(path, key);
    luts.push({ path: key, name: clip?.lut?.name ?? 'LUT', cube });
  }
  // LUTs that could not be read are dropped rather than left pointing at nothing.
  for (const tr of p.tracks) for (const c of tr.clips) if (c.lut) c.lut = keys.has(c.lut.path) ? { ...c.lut, path: keys.get(c.lut.path)! } : null;
  p.markIn = null;
  p.markOut = null;
  return { project: p, luts };
}

export function templateText(name: string, data: TemplateData): string {
  return JSON.stringify({ format: 1, app: APP_NAME, kind: 'template', name, data });
}

/**
 * Reads template data from a file or the workshop. Every media entry becomes an
 * empty slot, so a template can never point at files on this computer.
 */
export function parseTemplateData(raw: unknown): TemplateData {
  const d = raw as Partial<TemplateData> | null;
  if (!d || typeof d !== 'object' || !d.project || typeof d.project !== 'object' || !Array.isArray(d.project.tracks)) throw new Error('Invalid template');
  const media = Array.isArray(d.project.media) ? d.project.media : [];
  const slotted = media
    .filter((m) => m && typeof m.id === 'string')
    // An empty slot has no music of its own yet, so no beats either (nor a removed beat), and it is no
    // smooth slow-motion copy nor the indexed copy of a recording: the user's footage goes there.
    .map((m, i) => ({ ...m, path: '', size: 0, credit: undefined, beats: undefined, beatsOff: undefined, smoothOf: undefined, original: undefined, hasAudio: false, slot: { index: Number(m.slot?.index) || i + 1 } }));
  const project = normalizeProject({ ...d.project, media: slotted });
  // A slot holds ordinary footage, never a smooth copy with extra frames.
  for (const tr of project.tracks) for (const c of tr.clips) delete c.smoothFactor;
  const luts = (Array.isArray(d.luts) ? d.luts : []).filter(
    (l): l is TemplateLut => !!l && typeof l.path === 'string' && typeof l.cube === 'string' && /LUT_3D_SIZE/i.test(l.cube),
  );
  return { project, luts };
}

function entryFrom(file: string, path: string, text: string): TemplateEntry | null {
  try {
    const f = JSON.parse(text) as { kind?: string; name?: string; data?: unknown };
    if (f.kind !== 'template') return null;
    const data = parseTemplateData(f.data);
    return {
      file,
      path,
      name: (typeof f.name === 'string' && f.name.trim()) || data.project.name,
      data,
      slots: data.project.media.length,
      duration: projectDuration(data.project),
    };
  } catch {
    return null;
  }
}

export async function reloadTemplates(): Promise<void> {
  const files = await api.listTemplates().catch(() => []);
  useTemplates.setState({ list: files.map((f) => entryFrom(f.file, f.path, f.text)).filter((x): x is TemplateEntry => !!x) });
}

/** Saves template data into the library; returns the file path. */
export async function installTemplate(name: string, data: TemplateData): Promise<string> {
  const path = await api.saveTemplate(name, templateText(name, data));
  await reloadTemplates();
  return path;
}

export async function saveProjectAsTemplate(name: string): Promise<void> {
  const project = useEditor.getState().project;
  try {
    await installTemplate(name, await makeTemplateData(project));
    toast(t('tpl.saved', { name }), 'success');
  } catch (e) {
    toast(t('tpl.saveFailed', { err: errText(e) }), 'error');
  }
}

export async function removeTemplate(entry: TemplateEntry): Promise<void> {
  const ok = await confirmAction({ title: t('tpl.removeTitle', { name: entry.name }), confirm: t('common.delete'), cancel: t('common.cancel'), danger: true });
  if (!ok) return;
  await api.removeTemplate(entry.file);
  await reloadTemplates();
}

/** Opens a template as a new, unsaved project and asks for the clips. */
export async function startFromTemplate(entry: TemplateEntry): Promise<void> {
  if (!(await confirmDiscard())) return;
  const project = structuredClone(entry.data.project);
  project.name = entry.name;
  // Install the LUTs it carries and point the clips at the installed copies.
  const paths = new Map<string, string>();
  for (const lut of entry.data.luts) {
    const path = await api.installLutText(`${entry.name} — ${lut.name}`, lut.cube).catch(() => null);
    if (path) paths.set(lut.path, path);
  }
  if (paths.size) await reloadLuts();
  for (const tr of project.tracks) {
    for (const c of tr.clips) if (c.lut) c.lut = paths.has(c.lut.path) ? { ...c.lut, path: paths.get(c.lut.path)! } : null;
  }
  clearWaveforms();
  registerProjectFx(project);
  loadProject(project, null);
  for (const m of project.media) void analyzeMedia(m);
  openDialog(project.media.length ? 'fillTemplate' : null);
}

/**
 * Fits a clip to new media: keep its place, slow down footage that is too short, cut music that is.
 * Every picture is fitted on its own, so layers of the same footage stay alike. fillSlot passes sound here
 * only when it is music (see pictureOf): a picture's own sound follows its picture instead (followPicture).
 */
function fitClip(c: Clip, m: MediaAsset): void {
  if (c.type !== 'audio') c.type = m.kind === 'image' ? 'image' : 'video';
  if (m.kind === 'image') {
    // A still has no time axis: its in point, speed and speed curve go.
    c.in = 0;
    c.speed = 1;
    delete c.speedCurve;
    return;
  }
  const need = c.duration * c.speed;
  if (c.in + need > m.duration) c.in = Math.max(0, m.duration - need);
  if (need > m.duration && m.duration > 0 && c.type === 'audio') {
    // Shorter music is cut, not slowed down.
    c.in = 0;
    c.duration = m.duration / c.speed;
  } else if (need > m.duration && m.duration > 0) {
    c.in = 0;
    c.speed = Math.max(0.25, Math.round((m.duration / c.duration) * 1000) / 1000);
  }
}

/**
 * The picture whose own sound `sound` is: a clip of the same slot linked to it over the same stretch of the
 * timeline (else the linked one it overlaps most), as a video's sound split off onto an audio track. None
 * for music: sound with no linked picture of its slot playing with it.
 */
function pictureOf(sound: Clip, pictures: Clip[], tol: number): Clip | undefined {
  if (!sound.link) return undefined;
  let best: Clip | undefined;
  let most = tol;
  for (const v of pictures) {
    if (v.link !== sound.link) continue;
    if (Math.abs(v.start - sound.start) <= tol && Math.abs(clipEnd(v) - clipEnd(sound)) <= tol) return v;
    const overlap = Math.min(clipEnd(v), clipEnd(sound)) - Math.max(v.start, sound.start);
    if (overlap > most) {
      most = overlap;
      best = v;
    }
  }
  return best;
}

/**
 * Gives a picture's own sound the timing fitClip gave the picture (`was`: the picture's in point and speed
 * before), so the two stay in step. A sound that played from the same moment at the same pace (a video's
 * sound as it was split off, an L cut, a sound moved along the timeline with Alt) gets the picture's in
 * point and speed; any other (a J cut, a slipped sound) gets the same shift and change of pace of the
 * footage. It is never cut like music: only the part of a lead, tail or slip that would read before the
 * start of the file or past `end` (the end of the file, or of what the picture reads when even 0.25× leaves
 * it running past that) is trimmed off. A sound that would keep nothing that way (slipped far from its
 * picture) plays from the picture's in point at its speed instead.
 */
function followPicture(c: Clip, v: Clip, was: { in: number; speed: number }, end: number, tol: number): void {
  if (!(was.speed > 0) || (Math.abs(c.in - was.in) <= 1e-6 && Math.abs(c.speed - was.speed) <= 1e-9 * was.speed)) {
    c.in = v.in;
    c.speed = v.speed;
  } else {
    const r = v.speed / was.speed;
    c.in = v.in + (c.in - was.in) * r;
    c.speed *= r;
  }
  if (keepWithin(c, end, tol)) return;
  c.in = v.in;
  c.speed = v.speed;
  keepWithin(c, end, tol);
}

/**
 * Trims off the part of a sound that would read before the start of its file or past `end`, as a trim by
 * hand does (a speed curve is cut along, so what is left plays the same moments). False, and the clip left
 * as it is, when no more than `tol` seconds would be left.
 */
function keepWithin(c: Clip, end: number, tol: number): boolean {
  const from = c.in < -1e-9 ? c.start + localAtSource(c, -c.in) : c.start;
  const to = c.in + c.duration * c.speed > end + 1e-9 ? c.start + localAtSource(c, end - c.in) : clipEnd(c);
  if (!(to - from > tol)) return false;
  if (to < clipEnd(c)) trimEndTo(c, to);
  if (from > c.start) trimStartTo(c, from);
  c.in = Math.max(0, c.in);
  return true;
}

/** Puts a file into a slot (or replaces the file already in it). */
export async function fillSlot(slotId: string, path: string): Promise<boolean> {
  const slot = useEditor.getState().project.media.find((m) => m.id === slotId);
  if (!slot?.slot) return false;
  let f: FileToEdit;
  try {
    f = await fileToEdit(path);
  } catch (e) {
    // Why in a few words; ffprobe's lines to the console (AP-beat#3, round 2e).
    const name = path.split(/[\\/]/).pop() ?? path;
    toast(t('toast.importFailed', { name, err: readFailReason(e, `could not import ${name}`) }), 'error');
    return false;
  }
  const asset: MediaAsset = { ...assetFromFile(f), id: slotId, slot: slot.slot };
  if (slot.kind !== 'audio' && !asset.hasVideo && asset.kind !== 'image') {
    toast(t('tpl.needPicture', { name: slot.name }), 'error');
    return false;
  }
  if (slot.kind === 'audio' && !asset.hasAudio) {
    toast(t('tpl.needSound', { name: slot.name }), 'error');
    return false;
  }
  edit((d) => {
    const i = d.media.findIndex((m) => m.id === slotId);
    if (i < 0) return;
    // The slot keeps its number and name, so it can be found and replaced later.
    d.media[i] = { ...asset, name: `${slot.name.split(' · ')[0]} · ${asset.name}` };
    const clips = d.tracks.flatMap((tr) => tr.clips.filter((c) => c.mediaId === slotId));
    // Pictures first, each on its own as before: the sound of a video split off onto an audio track then
    // follows its picture (slowed with it when the footage is too short), while music is cut, not slowed.
    // A photo has no time axis: every clip of its slot, sound included, gets in 0 and speed 1.
    const pictures = clips.filter((c) => c.type !== 'audio');
    const tol = 0.5 / d.settings.fps;
    const own = new Map<string, Clip>();
    for (const c of clips) {
      const v = c.type === 'audio' && asset.kind !== 'image' ? pictureOf(c, pictures, tol) : undefined;
      if (v) own.set(c.id, v);
    }
    const was = new Map(pictures.map((c) => [c.id, { in: c.in, speed: c.speed }]));
    for (const v of pictures) fitClip(v, asset);
    for (const c of clips) {
      if (c.type !== 'audio') continue;
      const v = own.get(c.id);
      if (v) followPicture(c, v, was.get(v.id)!, Math.max(asset.duration, v.in + v.duration * v.speed), tol);
      else fitClip(c, asset);
    }
    for (const c of clips) c.name = asset.name;
  });
  void analyzeMedia(asset, f.info);
  return true;
}

/** Fills the empty slots in order with the given files; returns how many were used. */
export async function fillEmptySlots(paths: string[]): Promise<number> {
  const empty = projectSlots(useEditor.getState().project).filter(emptySlot);
  let used = 0;
  for (const slot of empty) {
    const path = paths[used];
    if (!path) break;
    used++;
    await fillSlot(slot.id, path);
  }
  if (paths.length > used) toast(t('tpl.extraFiles', { n: paths.length - used }));
  return used;
}

export async function fillSlotViaDialog(slotId: string): Promise<void> {
  const [path] = await api.openMediaDialog();
  if (path) await fillSlot(slotId, path);
}

export async function fillEmptySlotsViaDialog(): Promise<void> {
  const paths = await api.openMediaDialog();
  if (paths.length) await fillEmptySlots(paths);
}
