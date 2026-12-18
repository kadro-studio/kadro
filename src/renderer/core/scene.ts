// Resolves what is visible/audible at a given time. Used identically by the
// live preview and by export, which keeps the two in sync.
import { clipAnimModifier, LOOP_HITS, loopModifier, TRANSITIONS, transitionModifiers } from './effects';
import { propValue, sampleProp } from './keyframes';
import { combine, identity, type Mask, type Modifier } from './modifiers';
import { adjacentBefore, clipAtTime, clipEnd, emptySlot } from './project';
import { beatState, timelineBeats } from './rhythm';
import { hasCurve, sourceTimeAt, warpSegments } from './speed';
import type { Clip, MediaAsset, Project, Track } from './types';
import { fadeShape, type AudioSegment } from '../../shared/api';

export interface LayerPlan {
  clip: Clip;
  track: Track;
  /** Seconds since clip start (exceeds duration for transition tails). */
  localTime: number;
  /** Source media time for video clips. */
  sourceTime: number;
  x: number;
  y: number;
  scale: number;
  rotation: number;
  opacity: number;
  blur: number;
  fade: [number, number, number, number] | null;
  /** A transition's reveal, in frame space. */
  mask: Mask | null;
  /** An in/out animation's reveal ('wipe', 'iris'), across the layer's own visible box (see Modifier). */
  boxMask: Mask | null;
  reveal: number;
  tail: boolean;
  /** Set on both layers of a shader transition: they are mixed by its shader. */
  group: TransitionGroup | null;
  /**
   * Scale at the frame's own moment, when this plan is one of several taken
   * within the frame for motion blur: text and shapes are drawn once at this
   * size instead of once per sample.
   */
  rasterScale?: number;
  /**
   * What the clip's loop animation adds to x and y (project px), scale and
   * rotation. The fill behind the picture takes it back out, so a looping
   * picture never uncovers the frame. Missing when no loop is running.
   */
  loopMove?: { x: number; y: number; scale: number; rotation: number };
  /**
   * Seconds since clip start at the frame's own moment, when localTime is a
   * motion-blur sample's (unset otherwise; read it with frameLocal). The frame's
   * moment decides every hit on the beat, and effects that do not move the
   * picture are drawn at it.
   */
  frameTime?: number;
  /** Rate of the frames being drawn, set by the export (absent in the preview): see beatState. */
  outFps?: number;
}

/** Clip-local time of the frame a plan belongs to: its localTime unless the plan is a motion-blur sample. */
export function frameLocal(plan: LayerPlan): number {
  return plan.frameTime ?? plan.localTime;
}

export interface TransitionGroup {
  /** Id of the incoming clip; identifies the pair. */
  key: string;
  type: string;
  progress: number;
  params: Record<string, number> | undefined;
  role: 'from' | 'to';
}

/** Transitions implemented with layer modifiers; anything else is a shader transition. */
export function isModifierTransition(type: string): boolean {
  return (TRANSITIONS as readonly string[]).includes(type);
}

/**
 * The clip's loop animation at clip-local time `at`: one cycle per `duration`
 * seconds, or per beat of the music. `frame` is the frame's own moment (equal to
 * `at` unless `at` is a motion-blur sample's). A loop whose cycle starts with a
 * jump (LOOP_HITS) takes its cycle from the frame and the sample only ages it, so
 * the jump stays a cut; on the beat it also starts on the frames of the export's
 * rate (`outFps`, see beatState). Seamless loops are taken at their own moment.
 * The loop also runs on through the tail of a transition into the next clip, for
 * as long as the clip is still on screen (`at` then lies past its end).
 */
function loopFor(p: Project, clip: Clip, at: number, frame: number, outFps: number): Modifier | null {
  const loop = clip.animLoop;
  if (!loop || !loop.type || loop.type === 'none') return null;
  const hit = LOOP_HITS.has(loop.type);
  if (loop.beat) {
    const b = hit
      ? beatState(timelineBeats(p), clip.start + frame, [1], p.settings.fps, outFps, at - frame)
      : beatState(timelineBeats(p), clip.start + at, [1], p.settings.fps);
    // Before the first beat (or with no beat found yet) the clip rests.
    if (!b.on || b.since >= 999) return null;
    return loopModifier(loop.type, Math.min(0.999, b.since / b.length), b.index, loop.amount ?? 1);
  }
  const period = Math.max(0.05, loop.duration || 1);
  let turns = at / period;
  if (hit && at !== frame) {
    // The sample stays in the frame's own cycle.
    const c = Math.floor(frame / period);
    turns = Math.min(c + 0.999, Math.max(c, turns));
  }
  return loopModifier(loop.type, turns, Math.floor(turns), loop.amount ?? 1);
}

/** Longest motion-blur shutter, in frames. */
export const MAX_SHUTTER = 2;

/** How long the clip's shutter stays open, in frames (0: no motion blur). */
export function shutterOf(clip: Clip): number {
  const v = clip.motionBlur;
  return typeof v === 'number' && v > 0 ? Math.min(MAX_SHUTTER, v) : 0;
}

/**
 * Clip-local time at which a clip's movement is taken for one motion-blur
 * sample: `phase` runs -0.5..0.5 across `open` frames (the clip's own shutter
 * unless one is given). It never leaves the clip (a tail may run on past its
 * end), so a cut stays a cut.
 */
function motionTime(p: Project, clip: Clip, local: number, phase: number, tail: boolean, open = shutterOf(clip)): number {
  if (!phase || !open) return local;
  const at = local + (phase * open) / p.settings.fps;
  return tail ? Math.max(0, at) : Math.max(0, Math.min(Math.max(0, clip.duration - 1e-4), at));
}

function planFor(
  p: Project,
  clip: Clip,
  track: Track,
  t: number,
  mod: Modifier,
  media: Map<string, MediaAsset>,
  tail: boolean,
  phase = 0,
  loop: Modifier | null = null,
): LayerPlan {
  const { width, height, fps } = p.settings;
  const local = t - clip.start;
  let sourceTime = sourceTimeAt(clip, local);
  const m = clip.mediaId ? media.get(clip.mediaId) : undefined;
  if (m && m.duration > 0) sourceTime = Math.min(Math.max(0, sourceTime), Math.max(0, m.duration - 0.5 / fps));
  // The picture itself is the frame's; where it sits and how the effects that move it stand
  // is taken at the sample's moment (never across a 'hold' jump the frame has not made).
  const at = motionTime(p, clip, local, phase, tail);
  const plan: LayerPlan = {
    clip,
    track,
    localTime: at,
    sourceTime,
    x: sampleProp(clip, 'x', local, at) + mod.dx * width,
    y: sampleProp(clip, 'y', local, at) + mod.dy * height,
    scale: sampleProp(clip, 'scale', local, at) * mod.scale,
    rotation: sampleProp(clip, 'rotation', local, at) + mod.rotation,
    opacity: Math.max(0, Math.min(1, sampleProp(clip, 'opacity', local, at) * mod.opacity * fadeGain(clip, at))),
    blur: mod.blur,
    fade: mod.fade,
    mask: mod.mask,
    boxMask: mod.boxMask,
    reveal: mod.reveal,
    tail,
    group: null,
  };
  if (at !== local) {
    plan.rasterScale = propValue(clip, 'scale', local) * mod.scale;
    plan.frameTime = local;
  }
  // `mod` already holds the loop (the caller folded it in); this is only its share, for the fill.
  if (loop) plan.loopMove = { x: loop.dx * width, y: loop.dy * height, scale: loop.scale, rotation: loop.rotation };
  return plan;
}

/**
 * Visual layers at time t, bottom-most first.
 *
 * `phase` (-0.5..0.5) asks for one motion-blur sample: the layers are those of
 * time t, but clips with motion blur take their position, animation and the
 * time of the effects that move the picture from a moment that far across their
 * shutter; a transition takes its progress across the wider shutter of its two
 * clips, so blur on either clip blurs it for both. The frame's own moment still
 * decides every hit on the beat (effects, loops that start with a hit, 'hold'
 * keyframe jumps): a sample only ages a hit the frame has reached, so a hit
 * lands in full on its frame and a jump behaves like a cut. With phase 0 this
 * is simply the scene at t.
 *
 * `outFps` is the rate of the frames being drawn when it is not the project's
 * (an export's): every plan carries it, see beatState.
 */
export function resolveScene(p: Project, t: number, media: Map<string, MediaAsset>, phase = 0, outFps = 0): LayerPlan[] {
  const layers: LayerPlan[] = [];
  const aspect = p.settings.width / p.settings.height;
  for (const track of p.tracks) {
    if (track.kind !== 'video' || track.hidden) continue;
    const clip = clipAtTime(track, t);
    if (!clip || clip.type === 'audio') continue;
    const local = t - clip.start;
    const at = motionTime(p, clip, local, phase, false);
    let anim = clipAnimModifier(clip, at);
    // Text is revealed by whole characters: the frame's own moment decides how many.
    if (at !== local) anim.reveal = clipAnimModifier(clip, local).reveal;
    const loop = loopFor(p, clip, at, local, outFps);
    if (loop) anim = combine(anim, loop);
    const tr = clip.transition;
    const d = Math.min(tr.duration, clip.duration);
    if (tr.type !== 'none' && d > 0 && local < d) {
      const before = adjacentBefore(track, clip, p.settings.fps);
      // The outgoing clip, drawn under the transition (a sound clip never is).
      const prev = before && before.type !== 'audio' ? before : null;
      // A transition moves both clips: it is blurred when either has motion blur, across the wider shutter.
      const open = Math.max(shutterOf(clip), prev ? shutterOf(prev) : 0);
      const progress = Math.min(1, motionTime(p, clip, local, phase, false, open) / d);
      // The outgoing clip is still on screen: its loop runs on, on its own clock and shutter
      // (the moment planFor takes the tail's keyframes at).
      const prevLocal = prev ? t - prev.start : 0;
      const prevLoop = prev ? loopFor(p, prev, motionTime(p, prev, prevLocal, phase, true), prevLocal, outFps) : null;
      if (isModifierTransition(tr.type)) {
        const { a, b } = transitionModifiers(tr.type, progress, aspect);
        if (prev) layers.push(planFor(p, prev, track, t, prevLoop ? combine(a, prevLoop) : a, media, true, phase, prevLoop));
        layers.push(planFor(p, clip, track, t, combine(anim, b), media, false, phase, loop));
      } else {
        const group = { key: clip.id, type: tr.type, progress, params: tr.params };
        if (prev) {
          layers.push({ ...planFor(p, prev, track, t, prevLoop ?? identity(), media, true, phase, prevLoop), group: { ...group, role: 'from' } });
        }
        layers.push({ ...planFor(p, clip, track, t, anim, media, false, phase, loop), group: { ...group, role: 'to' } });
      }
    } else {
      layers.push(planFor(p, clip, track, t, anim, media, false, phase, loop));
    }
  }
  if (outFps > 0) for (const l of layers) l.outFps = outFps;
  return layers.filter((l) => l.opacity > 0.001);
}

/** How long past its end a clip keeps rendering because the next clip transitions from it. */
export function tailLength(p: Project, track: Track, clip: Clip): number {
  const tol = 0.5 / p.settings.fps;
  const next = track.clips.find((c) => c.id !== clip.id && Math.abs(c.start - clipEnd(clip)) <= tol);
  if (!next || next.transition.type === 'none') return 0;
  return Math.min(next.transition.duration, next.duration);
}

/** Fade multiplier (0..1) at clip-local time, for both the picture and the sound. */
export function fadeGain(clip: Clip, local: number): number {
  let g = 1;
  if (clip.fadeIn > 0 && local < clip.fadeIn) g *= fadeShape(clip.fadeInCurve, local / clip.fadeIn);
  const remaining = clip.duration - local;
  if (clip.fadeOut > 0 && remaining < clip.fadeOut) g *= fadeShape(clip.fadeOutCurve, remaining / clip.fadeOut);
  return g;
}

export function clipHasAudio(clip: Clip, media: Map<string, MediaAsset>): boolean {
  const m = clip.mediaId ? media.get(clip.mediaId) : undefined;
  // The sound of a video can sit on an audio track; a silent video has none to give, nor has a
  // photo (a template's video slot filled with one, a video relinked to one).
  if (clip.type === 'audio') return m?.kind === 'video' ? m.hasAudio : m?.kind !== 'image';
  if (clip.type !== 'video' || !m || clip.detached) return false;
  return m.hasAudio;
}

/** True when some track is soloed, so non-solo tracks are silent. */
export function soloActive(p: Project): boolean {
  return p.tracks.some((tr) => tr.solo);
}

function trackAudible(track: Track, solo: boolean): boolean {
  return !track.muted && (!solo || !!track.solo);
}

/** Linear gain of a clip at clip-local time (0 when muted). */
export function clipGain(clip: Clip, track: Track, local: number, solo = false): number {
  if (clip.muted || !trackAudible(track, solo)) return 0;
  return propValue(clip, 'volume', local) * track.volume * fadeGain(clip, local);
}

/** Restricts an audio plan to [start, end) and rebases it to start at 0. */
export function trimAudioPlan(segments: AudioSegment[], start: number, end: number): AudioSegment[] {
  const out: AudioSegment[] = [];
  for (const s of segments) {
    const a = Math.max(start, s.start);
    const b = Math.min(end, s.start + s.duration);
    if (b - a <= 1e-3) continue;
    const cutHead = a - s.start;
    const cutTail = s.start + s.duration - b;
    // A clip on a speed curve keeps its curve and starts further into it.
    const curved = !!s.warp?.length;
    out.push({
      ...s,
      sourceIn: curved ? s.sourceIn : s.sourceIn + cutHead * s.speed,
      sourceDuration: curved ? s.sourceDuration : (b - a) * s.speed,
      ...(curved ? { warpFrom: (s.warpFrom ?? 0) + cutHead } : {}),
      start: a - start,
      duration: b - a,
      fadeIn: Math.max(0, s.fadeIn - cutHead),
      fadeOut: Math.max(0, s.fadeOut - cutTail),
      volumeKeys: s.volumeKeys?.map((k) => ({ t: k.t - cutHead, v: k.v })),
    });
  }
  return out;
}

/** Audio segments to be mixed for export. */
export function audioPlan(p: Project, media: Map<string, MediaAsset>): AudioSegment[] {
  const out: AudioSegment[] = [];
  const solo = soloActive(p);
  for (const track of p.tracks) {
    if (!trackAudible(track, solo)) continue;
    for (const clip of track.clips) {
      if (clip.muted || !clipHasAudio(clip, media) || !clip.mediaId) continue;
      const m = media.get(clip.mediaId);
      // A template slot still waiting for its file is silent, as in the preview.
      if (!m || emptySlot(m)) continue;
      const keys = clip.keyframes.volume;
      const animated = !!keys && keys.length > 0;
      const volume = (animated ? 1 : clip.volume) * track.volume;
      if (volume <= 0 || (animated && keys.every((k) => k.v <= 0))) continue;
      const fx = clip.audioFx;
      out.push({
        path: m.path,
        sourceIn: clip.in,
        sourceDuration: clip.duration * clip.speed,
        speed: clip.speed,
        start: clip.start,
        duration: clip.duration,
        volume,
        fadeIn: Math.min(clip.fadeIn, clip.duration),
        fadeOut: Math.min(clip.fadeOut, clip.duration),
        fadeInCurve: clip.fadeInCurve,
        fadeOutCurve: clip.fadeOutCurve,
        volumeKeys: animated ? keys.map((k) => ({ t: k.t, v: k.v })) : undefined,
        eq: fx.low || fx.mid || fx.high ? { low: fx.low, mid: fx.mid, high: fx.high } : undefined,
        compressor: fx.compressor || undefined,
        // Along a speed curve the sound is laid out by the export before mixing.
        ...(hasCurve(clip) ? { warp: warpSegments(clip, 0, clip.duration) } : {}),
      });
    }
  }
  return out;
}
