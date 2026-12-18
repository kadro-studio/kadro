// Dynamic editing tools: camera moves, effects on the beat, zoom cuts and
// boomerangs (speed curves are in store/speed.ts). Each one is a single undo step.
import type { Draft } from 'immer';
import { api } from '../api';
import { loadArg } from './perf';
import { beatKeyframes, cameraMove, everyNth, type BeatFx, type CameraMove } from '../core/dynamic';
import { cloneClip, insertClip } from '../core/edit';
import { insertGap } from '../core/links';
import { clipEnd, findClip, makeClip, mediaMap, projectDuration, uid } from '../core/project';
import { clipBeats } from '../core/rhythm';
import { mirrorCurve } from '../core/speed';
import { clipHasAudio } from '../core/scene';
import { EPS, snapToFrame } from '../core/time';
import type { AnimProp, Clip, EffectBeat, Project } from '../core/types';
import { getFx } from '../engine/fx/registry';
import { fxName } from '../engine/fx/types';
import { useLang } from '../i18n';
import { addTrackDraft, clipsChanged } from './actions';
import { gridForClip } from './beats';
import { t } from '../i18n';
import { edit, select, toast, useEditor } from './editor';
import { confirmTransparent, importFiles } from './media';
import { toolFailText } from './readFail';
import { clipLabel } from '../core/clipNames';
import { carryBeatSettings } from '../core/mediaswap';

const st = () => useEditor.getState();

function draftClip(d: Draft<Project>, id: string): { clip: Draft<Clip>; track: Draft<Project>['tracks'][number] } | null {
  for (const track of d.tracks) {
    const clip = track.clips.find((c) => c.id === id);
    if (clip) return { clip, track };
  }
  return null;
}

/** Visual clips among the ids (or the selection). */
function visualTargets(ids: string[]): Clip[] {
  const p = st().project;
  return ids
    .map((id) => findClip(p, id))
    .filter((f): f is NonNullable<typeof f> => !!f && !f.track.locked && f.clip.type !== 'audio')
    .map((f) => f.clip);
}

// ---------------------------------------------------------------------------
// Camera moves and effects on the beat (keyframes)

function baseOf(c: Clip) {
  return { x: c.transform.x, y: c.transform.y, scale: c.transform.scale, rotation: c.transform.rotation, opacity: c.transform.opacity };
}

/** Shutter given to a clip when a tool is asked to add motion blur: the film look, half a frame. */
const FILM_SHUTTER = 0.5;

/** Puts a camera move (zoom, pan, handheld…) over each of the clips; `blur` also turns their motion blur on. Returns how many got it. */
export function applyCameraMove(ids: string[], move: CameraMove, strength: number, blur = false): number {
  const targets = visualTargets(ids);
  if (targets.length === 0) return 0;
  const { width: w, height: h } = st().project.settings;
  edit((d) => {
    for (const target of targets) {
      const c = draftClip(d, target.id)?.clip;
      if (!c) continue;
      const r = cameraMove(move, c.duration, baseOf(target), { w, h }, strength);
      for (const prop of ['x', 'y', 'scale', 'rotation'] as const) {
        // A new move replaces an earlier one rather than piling on top of it.
        delete c.keyframes[prop];
        if (r.statics[prop] !== undefined) c.transform[prop] = r.statics[prop]!;
      }
      for (const [prop, kfs] of Object.entries(r.keyframes) as [AnimProp, Clip['keyframes'][AnimProp]][]) c.keyframes[prop] = kfs;
      if (blur && !c.motionBlur) c.motionBlur = FILM_SHUTTER;
    }
  });
  return targets.length;
}

/** Removes keyframed motion (moves and beat effects) from the clips. */
export function clearMotion(ids: string[]): void {
  const targets = visualTargets(ids);
  edit((d) => {
    for (const target of targets) {
      const c = draftClip(d, target.id)?.clip;
      if (!c) continue;
      for (const prop of ['x', 'y', 'scale', 'rotation', 'opacity'] as const) {
        const kfs = c.keyframes[prop];
        if (!kfs?.length) continue;
        c.transform[prop] = kfs[0].v;
        delete c.keyframes[prop];
      }
    }
  });
}

export type BeatSource = { kind: 'markers' } | { kind: 'music'; clipId: string };

/** Beat times on the timeline: the project's markers, or the beat of a music clip. */
export async function beatTimes(source: BeatSource): Promise<{ times: number[]; bpm: number }> {
  const p = st().project;
  if (source.kind === 'markers') return { times: p.markers.map((m) => m.time).sort((a, b) => a - b), bpm: 0 };
  const f = findClip(p, source.clipId);
  const media = mediaMap(p);
  const m = f?.clip.mediaId ? media.get(f.clip.mediaId) : undefined;
  if (!f || !m || !clipHasAudio(f.clip, media)) return { times: [], bpm: 0 };
  // The music's own beat grid (found once for the file and kept with the project), or for a
  // clip past the stretch of a long file that the grid is found in, the beats of its own part.
  const grid = await gridForClip(f.clip, m);
  if (!grid) return { times: [], bpm: 0 };
  const fps = p.settings.fps;
  const clip = findClip(st().project, source.clipId)?.clip ?? f.clip;
  return { times: clipBeats(clip, grid).map((b) => snapToFrame(b.time, fps)).filter((x) => x >= clip.start && x < clipEnd(clip)), bpm: grid.bpm };
}

/**
 * Puts an effect that hits on the beat on each of the clips, or (`wholeFrame`)
 * on an adjustment layer above them, so the whole picture takes the hit. The
 * effect follows the music live: nothing is baked into keyframes. Returns the
 * number of clips that got it.
 */
export function applyBeatEffect(ids: string[], fxId: string, beat: EffectBeat | undefined, strength: number, wholeFrame: boolean, blur = false): number {
  const def = getFx(fxId);
  if (!def || def.kind !== 'effect') return 0;
  const targets = visualTargets(ids).filter((c) => c.type !== 'color');
  const params: Record<string, number> = Object.fromEntries(def.params.map((x) => [x.id, x.default]));
  // The strength scales how hard it hits, within the slider's range.
  const amount = def.params.find((x) => x.id === 'amount');
  if (amount) params.amount = Math.min(amount.max, Math.max(amount.min, amount.default * strength));
  const fresh = () => ({ id: uid(), type: fxId, enabled: true, params: { ...params }, ...(beat ? { beat } : {}) });
  if (wholeFrame) {
    const p = st().project;
    const from = targets.length ? Math.min(...targets.map((c) => c.start)) : 0;
    const to = targets.length ? Math.max(...targets.map(clipEnd)) : projectDuration(p);
    if (to - from <= EPS) return 0;
    const layer = makeClip('adjustment', { name: fxName(def, useLang.getState().lang), start: from, duration: to - from, effects: [fresh()], ...(blur ? { motionBlur: FILM_SHUTTER } : {}) });
    edit((d) => void addTrackDraft(d, 'video').clips.push(layer));
    select([layer.id]);
    return 1;
  }
  if (targets.length === 0) return 0;
  edit((d) => {
    for (const target of targets) {
      const c = draftClip(d, target.id)?.clip;
      if (!c) continue;
      // The same effect again replaces the earlier one rather than doubling the hit.
      c.effects = c.effects.filter((e) => e.type !== fxId);
      c.effects.push(fresh());
      if (blur && !c.motionBlur) c.motionBlur = FILM_SHUTTER;
    }
  });
  return targets.length;
}

/** Adds a punch, shake, swing or blink at every n-th beat over the clips. Returns the number of hits. */
export function applyBeatFx(ids: string[], fx: BeatFx, times: number[], every: number, strength: number, blur = false): number {
  const targets = visualTargets(ids);
  const { width: w, height: h } = st().project.settings;
  const beats = everyNth(times, every);
  let hits = 0;
  edit((d) => {
    for (const target of targets) {
      const c = draftClip(d, target.id)?.clip;
      if (!c) continue;
      const local = beats.map((b) => b - target.start).filter((b) => b >= 0 && b < target.duration);
      if (local.length === 0) continue;
      hits += local.length;
      const kfs = beatKeyframes(fx, local, target.duration, baseOf(target), { w, h }, strength);
      for (const [prop, list] of Object.entries(kfs) as [AnimProp, Clip['keyframes'][AnimProp]][]) c.keyframes[prop] = list;
      if (blur && !c.motionBlur) c.motionBlur = FILM_SHUTTER;
    }
  });
  return hits;
}

// ---------------------------------------------------------------------------
// Zoom cuts

/**
 * Alternates a punch-in on consecutive clips (the classic talking-head cut):
 * every second clip is `amount` larger. With one clip given, its whole track
 * is used. `push` adds a slow zoom inside each clip. Returns the clips changed.
 */
export function applyZoomCuts(ids: string[], amount: number, push: boolean): number {
  const p = st().project;
  let targets = visualTargets(ids);
  if (targets.length === 1) {
    const f = findClip(p, targets[0].id);
    targets = f ? f.track.clips.filter((c) => c.type !== 'audio') : targets;
  }
  targets = [...targets].sort((a, b) => a.start - b.start);
  if (targets.length < 2) return 0;
  const base = targets[0].keyframes.scale?.[0]?.v ?? targets[0].transform.scale;
  edit((d) => {
    targets.forEach((target, i) => {
      const c = draftClip(d, target.id)?.clip;
      if (!c) return;
      const s = base * (i % 2 ? 1 + amount : 1);
      c.transform.scale = s;
      if (push) {
        c.keyframes.scale = [
          { t: 0, v: s, ease: 'linear' },
          { t: c.duration, v: s * 1.05, ease: 'linear' },
        ];
      } else {
        delete c.keyframes.scale;
      }
    });
  });
  return targets.length;
}

// ---------------------------------------------------------------------------
// Boomerang

/**
 * Plays a video clip forwards and then backwards (`cycles` times there and
 * back), pushing later clips along. The backward parts are silent.
 */
export async function makeBoomerang(clipId: string, cycles = 1): Promise<boolean> {
  const p = st().project;
  const f = findClip(p, clipId);
  const m = f?.clip.mediaId ? mediaMap(p).get(f.clip.mediaId) : undefined;
  if (!f || !m || f.clip.type !== 'video' || f.track.locked) return false;
  // The way back is an opaque copy.
  if (!(await confirmTransparent(m, 'dyn.boomerang'))) return false;
  const clip = f.clip;
  // The parts go after the clip as it was read: it must still be there, as it was, after the question and the copy.
  if (clipsChanged([clip], 'dyn.boomerang', f.track.id)) return false;
  toast(t('dyn.boomerangWorking'));
  try {
    const out = await api.reverseRange(m.path, clip.in, clip.duration * clip.speed, false, ...loadArg('copy'));
    const [rev] = await importFiles([out]);
    if (!rev || clipsChanged([clip], 'dyn.boomerang', f.track.id)) return false;
    const fps = p.settings.fps;
    const n = Math.max(1, Math.min(4, Math.round(cycles)));
    const parts: Clip[] = [];
    for (let i = 0; i < n * 2 - 1; i++) {
      const c = cloneClip(clip);
      const backwards = i % 2 === 0;
      c.start = clipEnd(clip) + i * clip.duration;
      c.mediaId = backwards ? rev.id : clip.mediaId;
      c.in = backwards ? 0 : clip.in;
      c.name = backwards ? `${clip.name} (${t('tool.reverse').toLowerCase()})` : clip.name;
      c.transition = { ...c.transition, type: 'none' };
      c.animIn = { ...c.animIn, type: 'none' };
      c.fadeIn = 0;
      delete c.link;
      // The way back has no sound; a video carrying its own sound keeps it on the way forward.
      c.detached = backwards || clip.detached;
      if (backwards && c.speedCurve) c.speedCurve = mirrorCurve(c.speedCurve);
      parts.push(c);
    }
    const ids: string[] = [];
    edit((d) => {
      const track = d.tracks.find((tr) => tr.id === f.track.id);
      if (!track) return;
      insertGap(d, [track.id], clipEnd(clip), clip.duration * parts.length, 1 / fps, st().linking);
      for (const c of parts) {
        insertClip(track, c);
        ids.push(c.id);
      }
      // The way back is silent and the way forward keeps the file: the beat settings stay where they are.
      carryBeatSettings(d, m.id, rev.id);
    });
    select([clipId, ...ids]);
    toast(t('dyn.boomerangDone'), 'success');
    return true;
  } catch (e) {
    // The clip named as the timeline shows it, why in a few words; ffmpeg's lines to the console (AP-beat#3).
    toast(toolFailText(e, clipLabel(p, clip)), 'error');
    return false;
  }
}
