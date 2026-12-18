// Turns resolved layer plans into compositor draw items, given a source provider
// (live media elements for preview, decoded frames for export).
import { curvesActive, curvesTable, hslActive, hslVector } from '../core/curves';
import { effectiveAdjust } from '../core/effects';
import { sampleProp } from '../core/keyframes';
import { effectBeat } from '../core/rhythm';
import { contentSize } from '../core/geometry';
import { inBox } from '../core/modifiers';
import { emptySlot } from '../core/project';
import { frameLocal, type LayerPlan } from '../core/scene';
import type { Adjust, ChromaKey, Clip, ClipEffect, ClipLut, ColorWheels, MediaAsset, Project, Wheel } from '../core/types';
import { movesPicture, usesBeat, type FxDef } from './fx/types';
import { getLut } from './lut';
import { hexToRgb, type DrawItem, type TexSource } from './gl';
import { getFx, paramValues } from './fx/registry';
import { rasterizeText } from './text';
import { rasterizeShape } from './shape';
import { slotSource } from './slot';

export interface SourceProvider {
  source(plan: LayerPlan, media: MediaAsset | undefined): TexSource | null;
}

export function buildItems(
  project: Project,
  plans: LayerPlan[],
  media: Map<string, MediaAsset>,
  provider: SourceProvider,
  renderScale: number,
  textCachePrefix = '',
): DrawItem[] {
  const { width: W, height: H } = project.settings;
  const items: DrawItem[] = [];
  for (let plan of plans) {
    const clip = plan.clip;
    let source: TexSource | null = null;
    let content = { w: W, h: H };
    if (clip.type === 'text' && clip.text) {
      const raster = rasterizeText(textCachePrefix + clip.id, clip.text, renderScale * Math.max(1, Math.abs(plan.rasterScale ?? plan.scale)), plan.reveal);
      content = { w: raster.canvas.width / raster.scale, h: raster.canvas.height / raster.scale };
      source = {
        key: `t:${clip.id}`,
        kind: 'element',
        el: raster.canvas,
        width: raster.canvas.width,
        height: raster.canvas.height,
        version: raster.key,
      };
    } else if (clip.type === 'shape' && clip.shape) {
      const raster = rasterizeShape(textCachePrefix + clip.id, clip.shape, renderScale * Math.max(1, Math.abs(plan.rasterScale ?? plan.scale)));
      content = { w: raster.canvas.width / raster.scale, h: raster.canvas.height / raster.scale };
      source = { key: `s:${clip.id}`, kind: 'element', el: raster.canvas, width: raster.canvas.width, height: raster.canvas.height, version: raster.key };
    } else if (clip.type === 'adjustment') {
      // Covers the frame and processes what is already drawn under it.
      source = { key: `adj:${clip.id}`, kind: 'adjust', width: W, height: H, version: 0 };
      plan = { ...plan, x: 0, y: 0, scale: 1, rotation: 0 };
    } else if (clip.type === 'overlay' && clip.overlay) {
      const def = getFx(clip.overlay.id);
      if (!def || def.kind !== 'generator') continue;
      // Drawn at output resolution, then placed like any full-frame layer.
      source = {
        key: `g:${clip.id}`,
        kind: 'generator',
        width: Math.max(2, Math.round(W * renderScale)),
        height: Math.max(2, Math.round(H * renderScale)),
        version: 0,
        gen: { def, params: paramValues(def, clip.overlay.params), colorA: hexToRgb(clip.overlay.colorA), colorB: hexToRgb(clip.overlay.colorB) },
      };
    } else if (clip.type === 'color') {
      source = { key: 'solid', kind: 'color', width: W, height: H, version: 0, color: [...hexToRgb(clip.color), 1] };
    } else {
      const m = clip.mediaId ? media.get(clip.mediaId) : undefined;
      // A fill makes the clip a full-frame layer: a wipe or iris animation reveals its picture across
      // the frame, as it reveals the fill (a transition's mask wins while one runs, as for the fill).
      if (plan.boxMask && hasBackgroundFill(clip)) plan = { ...plan, mask: plan.mask ?? inBox(plan.boxMask, W / H), boxMask: null };
      source = m && emptySlot(m) ? slotSource(m) : provider.source(plan, m);
      content = contentSize(clip, m, W, H);
      const bg = source && backgroundItem(plan, source, m, W, H);
      if (bg) items.push(bg);
    }
    if (!source) continue;
    const { adjust, colorize } = effectiveAdjust(clip);
    // The frame's own moment (plan.localTime too, unless the plan is a motion-blur sample).
    const frame = frameLocal(plan);
    let effects = source.kind === 'color' ? [] : resolveEffects(clip.effects, project, clip.start, plan.localTime, frame, plan.outFps ?? 0);
    let chroma = clip.chroma;
    // The key must see the original colours: with effects present it runs as the first pass.
    if (chroma.enabled && effects.length > 0) {
      effects = [{ def: CHROMA_PASS, params: chromaParams(chroma) }, ...effects];
      chroma = { ...chroma, enabled: false };
    }
    items.push({
      plan,
      content,
      source,
      adjust,
      wheels: wheelVectors(clip.wheels),
      colorize,
      chroma,
      blend: clip.blend,
      effects,
      lut: resolveLut(clip.lut),
      curves: curvesActive(clip.curves) ? curvesTable(clip.curves) : null,
      hsl: hslActive(clip.hsl) ? hslVector(clip.hsl) : null,
      time: frame,
    });
  }
  return items;
}

const NO_CHROMA: ChromaKey = { enabled: false, color: '#00ff00', similarity: 0, smoothness: 0, spill: 0 };
const NEUTRAL: Adjust = { exposure: 0, brightness: 0, contrast: 0, saturation: 0, temperature: 0, tint: 0, hue: 0, highlights: 0, shadows: 0, vignette: 0, blur: 0, sharpen: 0 };

/**
 * True for a clip drawn over a background fill (a video or picture with one on), whether
 * or not the fill is drawn on this frame: its picture reveals in frame space like the fill.
 */
export function hasBackgroundFill(clip: Clip): boolean {
  return !!clip.bgFill && clip.bgFill !== 'none' && (clip.type === 'video' || clip.type === 'image');
}

/**
 * The fill behind a picture that does not cover the frame (a vertical phone video
 * in a 16:9 project): a blurred, enlarged copy of the same picture, or a colour.
 * Drawn before the clip, fading with it; shader transitions mix layers themselves,
 * so the fill is left out while one runs.
 */
function backgroundItem(plan: LayerPlan, source: TexSource, m: MediaAsset | undefined, W: number, H: number): DrawItem | null {
  const clip = plan.clip;
  if (!hasBackgroundFill(clip) || plan.group) return null;
  const bgClip = { ...clip, crop: { left: 0, top: 0, right: 0, bottom: 0 }, mask: { ...clip.mask, shape: 'none' as const } };
  // The fill ignores the clip's own position, size and turn. It moves, scales and
  // reveals with in/out animations and transitions (slide, push, zoom, wipe), so it
  // never hides the outgoing clip early. Their share is what the plan adds to the
  // clip's values (read exactly as planFor read them for this sample), less the
  // loop animation's (plan.loopMove). The fill stays in frame space, as its picture
  // does (see buildItems): a wipe or iris animation reveals it across the frame with
  // the picture's progress, and while a transition runs, its mask wins.
  const t = plan.localTime;
  const f = frameLocal(plan);
  const ownScale = sampleProp(clip, 'scale', f, t) || 1;
  let motion = plan.scale / ownScale;
  const base = {
    ...plan,
    clip: bgClip,
    x: plan.x - sampleProp(clip, 'x', f, t),
    y: plan.y - sampleProp(clip, 'y', f, t),
    rotation: plan.rotation - sampleProp(clip, 'rotation', f, t),
    blur: 0,
    mask: plan.mask ?? (plan.boxMask && inBox(plan.boxMask, W / H)),
    boxMask: null,
  };
  // A loop animation moves the picture only: the fill stays put and keeps the frame covered.
  // Its opacity stays whole, so a blink dims the fill with the picture, as fades do.
  const loop = plan.loopMove;
  if (loop) {
    base.x -= loop.x;
    base.y -= loop.y;
    base.rotation -= loop.rotation;
    motion /= loop.scale || 1;
  }
  const common = { wheels: null, colorize: null, chroma: NO_CHROMA, blend: 'normal' as const, effects: [], lut: null, curves: null, hsl: null, time: f };
  if (clip.bgFill === 'color') {
    return {
      ...common,
      plan: { ...base, scale: motion },
      content: { w: W, h: H },
      source: { key: 'solid', kind: 'color', width: W, height: H, version: 0, color: [...hexToRgb(clip.bgColor), 1] },
      adjust: NEUTRAL,
    };
  }
  // The picture at its natural proportions, enlarged until it covers the frame.
  const fit = m && m.width && m.height ? Math.min(W / m.width, H / m.height) : 1;
  const content = m && m.width && m.height ? { w: m.width * fit, h: m.height * fit } : { w: W, h: H };
  const cover = Math.max(W / content.w, H / content.h) * 1.08;
  return {
    ...common,
    plan: { ...base, scale: cover * motion },
    content,
    source,
    adjust: { ...NEUTRAL, blur: clip.bgBlur, brightness: -12, saturation: -8 },
  };
}

const CHROMA_PASS: FxDef = {
  id: 'internal.chroma',
  kind: 'effect',
  name: 'Chroma key',
  source: 'builtin',
  params: ['kr', 'kg', 'kb', 'similarity', 'smoothness', 'spill'].map((id) => ({ id, name: id, min: 0, max: 1, default: 0 })),
  glsl: `
vec2 cbcr(vec3 c) {
  return vec2(-0.168736 * c.r - 0.331264 * c.g + 0.5 * c.b, 0.5 * c.r - 0.418688 * c.g - 0.081312 * c.b);
}
vec4 effect(vec2 uv) {
  vec4 s = src(uv);
  float d = distance(cbcr(s.rgb), cbcr(vec3(kr, kg, kb)));
  float a = smoothstep(similarity, similarity + smoothness, d);
  float sp = (1.0 - smoothstep(similarity, similarity + smoothness + 0.2, d)) * spill;
  return vec4(mix(s.rgb, vec3(luma(s.rgb)), sp), s.a * a);
}`,
};

/** Same mapping as the compositor's built-in key (gl.ts). */
function chromaParams(k: ChromaKey): number[] {
  return [...hexToRgb(k.color), (k.similarity / 100) * 0.5, (k.smoothness / 100) * 0.3 + 0.001, k.spill / 100];
}

/** Colour-wheel position → per-channel offset (cosine hue spread, plus brightness). */
function wheelVector(w: Wheel, strength: number): [number, number, number] {
  const r = Math.min(1, Math.hypot(w.x, w.y));
  const a = Math.atan2(w.y, w.x);
  const t = (2 * Math.PI) / 3;
  return [Math.cos(a), Math.cos(a - t), Math.cos(a + t)].map((c) => (c * r * 0.5 + w.l * 0.5) * strength) as [number, number, number];
}

export function wheelVectors(w: ColorWheels): DrawItem['wheels'] {
  if (![w.lift, w.gamma, w.gain].some((x) => x.x || x.y || x.l)) return null;
  return { lift: wheelVector(w.lift, 0.5), gamma: wheelVector(w.gamma, 1), gain: wheelVector(w.gain, 1) };
}

function resolveLut(lut: ClipLut | null): DrawItem['lut'] {
  if (!lut || lut.amount <= 0) return null;
  const data = getLut(lut.path);
  return data ? { key: lut.path, size: data.size, data: data.data, amount: lut.amount / 100 } : null;
}

/**
 * The clip's enabled effects with their u_time and u_beat. `start` is the clip's
 * start on the timeline; `sample` and `frame` are the clip-local moments of this
 * motion-blur sample and of its frame (equal without motion blur). An effect that
 * moves the picture runs at the sample's moment, its hit decided by the frame and
 * only aged by the sample; any other is drawn at the frame's moment in every
 * sample. `outFps` is the rate of the frames being drawn (see beatState).
 */
function resolveEffects(effects: ClipEffect[], project: Project, start: number, sample: number, frame: number, outFps: number): DrawItem['effects'] {
  const out: DrawItem['effects'] = [];
  for (const e of effects) {
    if (!e.enabled) continue;
    const def = getFx(e.type);
    if (!def || def.kind !== 'effect') continue;
    const params = paramValues(def, e.params);
    const time = movesPicture(def, params) ? sample : frame;
    if (usesBeat(def)) {
      const b = effectBeat(project, e.beat, start + frame, outFps, time - frame);
      out.push({ def, params, time, beat: [b.since, b.length, b.index, b.on ? 1 : 0] });
    } else out.push({ def, params, time });
  }
  return out;
}
