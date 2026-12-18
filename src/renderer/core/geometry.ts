import type { LayerPlan } from './scene';
import type { Clip, Crop, MediaAsset } from './types';

export interface Size {
  w: number;
  h: number;
}

/** Oriented rectangle of a layer's visible area, project pixels. */
export interface Box {
  cx: number;
  cy: number;
  w: number;
  h: number;
  /** Degrees, clockwise. */
  rotation: number;
}

/** Size (project px, at scale 1) of a clip's uncropped content. */
export function contentSize(clip: Clip, media: MediaAsset | undefined, frameW: number, frameH: number, textSize?: Size): Size {
  if (clip.type === 'color' || clip.type === 'adjustment' || clip.type === 'overlay') return { w: frameW, h: frameH };
  if (clip.type === 'text') return textSize ?? { w: 0, h: 0 };
  if (clip.type === 'shape' && clip.shape) {
    // Same padding as the shape rasteriser (stroke plus a 2px margin).
    const pad = Math.ceil(clip.shape.strokeWidth) + 2;
    return { w: clip.shape.width + pad * 2, h: clip.shape.height + pad * 2 };
  }
  if (!media || !media.width || !media.height) return { w: frameW, h: frameH };
  const fit = Math.min(frameW / media.width, frameH / media.height);
  const s = stretchOf(clip);
  return { w: media.width * fit * s.x, h: media.height * fit * s.y };
}

/** Width and height stretch: pictures only (text and shapes keep their own sizes). */
export function stretchOf(clip: Clip): { x: number; y: number } {
  if (clip.type !== 'video' && clip.type !== 'image') return { x: 1, y: 1 };
  return { x: clip.transform.stretchX || 1, y: clip.transform.stretchY || 1 };
}

/** Scale at which a media clip (stretched or not) would cover the whole frame. */
export function fillScale(media: MediaAsset | undefined, frameW: number, frameH: number, stretch = { x: 1, y: 1 }): number {
  if (!media || !media.width || !media.height) return 1;
  const fit = Math.min(frameW / media.width, frameH / media.height);
  return Math.max(frameW / (media.width * fit * stretch.x), frameH / (media.height * fit * stretch.y));
}

export function layerBox(plan: LayerPlan, content: Size, frameW: number, frameH: number): Box {
  const { crop } = plan.clip;
  const x0 = -content.w / 2 + crop.left * content.w;
  const x1 = content.w / 2 - crop.right * content.w;
  const y0 = -content.h / 2 + crop.top * content.h;
  const y1 = content.h / 2 - crop.bottom * content.h;
  const rad = (plan.rotation * Math.PI) / 180;
  const lx = ((x0 + x1) / 2) * plan.scale;
  const ly = ((y0 + y1) / 2) * plan.scale;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return {
    cx: frameW / 2 + plan.x + lx * cos - ly * sin,
    cy: frameH / 2 + plan.y + lx * sin + ly * cos,
    w: Math.max(0, (x1 - x0) * plan.scale),
    h: Math.max(0, (y1 - y0) * plan.scale),
    rotation: plan.rotation,
  };
}

/**
 * Texels of transparent margin, on every side, that an effect stack needs to draw `reach` (a
 * fraction of the picture's width, in every direction) past a w x h picture. Capped so the padded
 * texture fits the GPU's largest (`maxTex`); 0 when nothing reaches out or there is no room.
 */
export function effectMargin(reach: number, w: number, h: number, maxTex: number): number {
  return reach > 0 ? Math.max(0, Math.min(Math.ceil(reach * w) + 2, Math.floor((maxTex - Math.max(w, h)) / 2))) : 0;
}

export type Rect4 = [number, number, number, number];

/**
 * Where a layer goes whose effects drew into a transparent margin of `pad` texels around its
 * tw x th picture texture (see effectMargin). A side without crop moves out by the margin; a
 * cropped side stays on its crop line, and the margin is cut there too.
 * - quad: x0, y0, x1, y1 in project px around the content's centre;
 * - local: the same corners as fractions of the uncropped, unflipped content (0,0 = top-left);
 * - pic: those fractions in the picture, flips applied (the unpadded draw's uv);
 * - uv: the corners in the padded texture; texel: one of its texels.
 */
export function paddedRect(
  content: Size,
  crop: Crop,
  flipH: boolean,
  flipV: boolean,
  tw: number,
  th: number,
  pad: number,
): { quad: Rect4; local: Rect4; pic: Rect4; uv: Rect4; texel: [number, number] } {
  const fx = pad / tw;
  const fy = pad / th;
  const open = (v: number) => v < 1e-6;
  const x0 = open(crop.left) ? -content.w / 2 - fx * content.w : -content.w / 2 + crop.left * content.w;
  const x1 = open(crop.right) ? content.w / 2 + fx * content.w : content.w / 2 - crop.right * content.w;
  const y0 = open(crop.top) ? -content.h / 2 - fy * content.h : -content.h / 2 + crop.top * content.h;
  const y1 = open(crop.bottom) ? content.h / 2 + fy * content.h : content.h / 2 - crop.bottom * content.h;
  const local: Rect4 = [
    open(crop.left) ? -fx : crop.left,
    open(crop.top) ? -fy : crop.top,
    open(crop.right) ? 1 + fx : 1 - crop.right,
    open(crop.bottom) ? 1 + fy : 1 - crop.bottom,
  ];
  const pic: Rect4 = [flipH ? 1 - local[0] : local[0], flipV ? 1 - local[1] : local[1], flipH ? 1 - local[2] : local[2], flipV ? 1 - local[3] : local[3]];
  const tu = (u: number) => (u * tw + pad) / (tw + 2 * pad);
  const tv = (v: number) => (v * th + pad) / (th + 2 * pad);
  return {
    quad: [x0, y0, x1, y1],
    local,
    pic,
    uv: [tu(pic[0]), tv(pic[1]), tu(pic[2]), tv(pic[3])],
    texel: [1 / (tw + 2 * pad), 1 / (th + 2 * pad)],
  };
}

export function pointInBox(box: Box, px: number, py: number): boolean {
  const rad = (-box.rotation * Math.PI) / 180;
  const dx = px - box.cx;
  const dy = py - box.cy;
  const lx = dx * Math.cos(rad) - dy * Math.sin(rad);
  const ly = dx * Math.sin(rad) + dy * Math.cos(rad);
  return Math.abs(lx) <= box.w / 2 && Math.abs(ly) <= box.h / 2;
}
