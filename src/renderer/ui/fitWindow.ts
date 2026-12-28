import { TITLE_BAR_HEIGHT } from '../../shared/brand';

// Places and sizes of things that have to stay in sight: the font list, the rotation handle of the selected clip, the
// side panels, the timeline and the frame of the tour. Only arithmetic: the callers measure.

export interface Size {
  width: number;
  height: number;
}

/** Free strip kept between a list and the edges of the window. */
const EDGE = 8;
/** Where that strip ends at the top: over the title bar a press would move the window instead of reaching the list. */
const TOP = TITLE_BAR_HEIGHT + EDGE;

// ---------------------------------------------------------------- font list

/** Distance between the button and its list. */
const LIST_GAP = 4;
/** The scrolling part of the font list is never taller than this. */
export const FONT_LIST_HEIGHT = 340;

export interface FontMenuPlace {
  left: number;
  width: number;
  /** Distance from the window's top (the list hangs under its button)... */
  top?: number;
  /** ...or from its bottom (it stands on its button, and stays there while a search makes it shorter). */
  bottom?: number;
  /** Height limit of the scrolling part. */
  listHeight: number;
}

/**
 * Where the font list opens: as wide as its button, under it when it is whole there, otherwise over it, otherwise on
 * the roomier side with a shorter scrolling part. `frame` is the height of everything but the scrolling part. The
 * full height counts, not the height of the fonts found at the moment: clearing the search must not make it leave
 * the window.
 */
export function placeFontMenu(button: { left: number; top: number; bottom: number; width: number }, frame: number, view: Size): FontMenuPlace {
  const under = Math.max(TOP, button.bottom + LIST_GAP);
  const over = Math.min(view.height - EDGE, button.top - LIST_GAP);
  const roomUnder = view.height - EDGE - under;
  const roomOver = over - TOP;
  const whole = frame + FONT_LIST_HEIGHT;
  const down = whole <= roomUnder || (whole > roomOver && roomUnder >= roomOver);
  const width = Math.min(button.width, view.width - 2 * EDGE);
  return {
    left: Math.max(EDGE, Math.min(button.left, view.width - EDGE - width)),
    width,
    ...(down ? { top: under } : { bottom: view.height - over }),
    listHeight: Math.max(0, Math.min(FONT_LIST_HEIGHT, (down ? roomUnder : roomOver) - frame)),
  };
}

// ---------------------------------------------------------------- rotation handle

/** From the box's edge to the centre of the handle (.sel-rotate in styles.css: 30 px up, 10 px wide, 1 px border). */
export const HANDLE_REACH = 24;
export const HANDLE_RADIUS = 5;
/** Distance the centre of a moved handle keeps from the edges of the picture area. */
const HANDLE_INSET = 14;
/** ...from the middle of the box, where people take a clip to move it, and from the point the box turns about. */
const HANDLE_CLEAR = 20;
/** ...and from the stretch handle on the box's bottom edge. */
const STRETCH_CLEAR = 12;
/** In a lower box the usual depth under the top edge is too close to its middle. */
const HANDLE_MIN_BOX = 2 * (HANDLE_REACH + HANDLE_CLEAR);

export interface Point {
  x: number;
  y: number;
}

/** The selection box in the picture area: its centre, its size and its turn in degrees. */
export interface TurnedBox extends Size {
  cx: number;
  cy: number;
  rotation: number;
  /** The point it turns about, in the picture area: not its centre when the clip is cropped. */
  pivot: Point;
}

/**
 * Where the rotation handle's centre goes, from the box's top left corner along the box's own sides. Null: over the
 * top edge as usual, which is so whenever the handle is whole inside the picture area there. Otherwise it stands
 * under the top edge, or under the edge of the area when the box starts beyond it; a box too low for that gets it
 * under its bottom edge. When the box's middle line is out of sight, the handle takes the visible part of the box
 * nearest to that line. A moved handle never lies on the middle of the box or on the point it turns about.
 */
export function placeRotateHandle(box: TurnedBox, area: Size): Point | null {
  const rad = (box.rotation * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const mid = box.width / 2;
  const toArea = (x: number, y: number): Point => ({
    x: box.cx + (x - mid) * cos - (y - box.height / 2) * sin,
    y: box.cy + (x - mid) * sin + (y - box.height / 2) * cos,
  });
  const toBox = (p: Point): Point => ({
    x: (p.x - box.cx) * cos + (p.y - box.cy) * sin + mid,
    y: -(p.x - box.cx) * sin + (p.y - box.cy) * cos + box.height / 2,
  });
  const inside = (p: Point, inset: number) => p.x >= inset && p.y >= inset && p.x <= area.width - inset && p.y <= area.height - inset;

  if (inside(toArea(mid, -HANDLE_REACH), HANDLE_RADIUS)) return null;

  const keepOff = [
    { x: mid, y: box.height / 2, r: HANDLE_CLEAR },
    { ...toBox(box.pivot), r: HANDLE_CLEAR },
    { x: mid, y: box.height, r: STRETCH_CLEAR },
  ];
  const clear = (p: Point) => keepOff.every((k) => Math.hypot(p.x - k.x, p.y - k.y) >= k.r - 0.001);
  /** The first free point round one of those places, from straight under it upwards at both sides. */
  const beside = (inset: number): Point | null => {
    for (let deg = 0; deg <= 180; deg += 15) {
      for (const k of keepOff) {
        for (const a of [(deg * Math.PI) / 180, (-deg * Math.PI) / 180]) {
          const p = { x: k.x + k.r * Math.sin(a), y: k.y + k.r * Math.cos(a) };
          if (clear(p) && inside(toArea(p.x, p.y), inset)) return p;
        }
      }
    }
    return null;
  };

  const low = box.height + HANDLE_REACH;
  const under = { x: mid, y: low };
  if (box.height < HANDLE_MIN_BOX && inside(toArea(mid, low), HANDLE_RADIUS) && clear(under)) return under;

  // The first free point of the middle line, from the top edge down, that lies inside the area.
  let from = HANDLE_REACH;
  let to = low;
  const start = toArea(mid, 0);
  for (const [at, step, size] of [
    [start.x, -sin, area.width],
    [start.y, cos, area.height],
  ]) {
    const a = HANDLE_INSET - at;
    const b = size - HANDLE_INSET - at;
    if (Math.abs(step) < 1e-6) {
      if (a > 0 || b < 0) to = -Infinity;
    } else {
      from = Math.max(from, Math.min(a / step, b / step));
      to = Math.min(to, Math.max(a / step, b / step));
    }
  }
  if (from <= to) {
    // Going down past one place can lead into another one: as many rounds as there are places.
    let y = from;
    for (let i = 0; i < keepOff.length; i++) {
      for (const k of keepOff) {
        const half = Math.sqrt(Math.max(0, k.r ** 2 - (mid - k.x) ** 2));
        if (Math.abs(y - k.y) < half) y = k.y + half;
      }
    }
    if (y <= to) return { x: mid, y };
    return beside(HANDLE_INSET) ?? { x: mid, y: from };
  }

  for (const inset of [HANDLE_INSET, HANDLE_RADIUS]) {
    const corners = [toArea(0, 0), toArea(box.width, 0), toArea(box.width, box.height), toArea(0, box.height)];
    const seen = visiblePart(corners, inset, area).map(toBox);
    if (!seen.length) continue;
    const off = Math.min(...seen.map((p) => Math.abs(p.x - mid)));
    // One corner, or the two ends of an edge along the middle line: then the place on it nearest to the usual depth.
    const nearest = seen.filter((p) => Math.abs(p.x - mid) < off + 0.5).sort((p, q) => p.y - q.y);
    const top = nearest[0];
    const end = nearest[nearest.length - 1];
    const y = Math.max(top.y, Math.min(end.y, HANDLE_REACH));
    const place = { x: end.y > top.y ? top.x + ((end.x - top.x) * (y - top.y)) / (end.y - top.y) : top.x, y };
    if (clear(place)) return place;
    return beside(inset) ?? place;
  }
  // The box is out of sight.
  return null;
}

/** The corners of what is left of a convex shape inside the area less `inset` at each side. */
function visiblePart(shape: Point[], inset: number, area: Size): Point[] {
  // How far a point is inside each of the four edges (negative: beyond it).
  const edges: ((p: Point) => number)[] = [(p) => p.x - inset, (p) => p.y - inset, (p) => area.width - inset - p.x, (p) => area.height - inset - p.y];
  let left = shape;
  for (const depth of edges) {
    left = left.flatMap((p, i) => {
      const next = left[(i + 1) % left.length];
      const a = depth(p);
      const b = depth(next);
      const kept = a >= 0 ? [p] : [];
      if (a >= 0 === b >= 0) return kept;
      const k = a / (a - b);
      return [...kept, { x: p.x + (next.x - p.x) * k, y: p.y + (next.y - p.y) * k }];
    });
  }
  return left;
}

// ---------------------------------------------------------------- side panels

/** Limits of a side panel's width, and the least width of the middle one (.workspace in styles.css has them too). */
const SIDE_MIN = 220;
const SIDE_MAX = 620;
const MIDDLE_MIN = 320;
/** Both splitters. */
const SPLITTERS = 8;

/** The width a side panel gets when it is dragged to `wanted`: the other one keeps its width, the middle its least. */
export function sideWidth(wanted: number, other: number, room: number): number {
  return Math.max(SIDE_MIN, Math.min(SIDE_MAX, room - SPLITTERS - MIDDLE_MIN - other, wanted));
}

// ---------------------------------------------------------------- timeline

/** The least heights of the timeline and of the preview over it (.workspace in styles.css has them too). */
const TIMELINE_MIN = 160;
const PREVIEW_MIN = 200;
/** The splitter between them. */
const ROW_SPLITTER = 4;

/** The height the timeline gets when it is dragged to `wanted`: the preview keeps its least. */
export function timelineHeight(wanted: number, room: number): number {
  return Math.max(TIMELINE_MIN, Math.min(room - ROW_SPLITTER - PREVIEW_MIN, wanted));
}

// ---------------------------------------------------------------- frame of the tour

/** Distance between the shown element and its frame, and the width of the frame's outline (.tour-spot in styles.css). */
const SPOT_PAD = 8;
const SPOT_OUTLINE = 2;

/** The frame round an element (its place in the window), kept inside the window together with its outline. */
export function placeTourSpot(target: { x: number; y: number; w: number; h: number }, view: Size): { left: number; top: number } & Size {
  const within = (at: number, size: number) => Math.max(SPOT_OUTLINE, Math.min(size - SPOT_OUTLINE, at));
  const left = within(target.x - SPOT_PAD, view.width);
  const top = within(target.y - SPOT_PAD, view.height);
  return {
    left,
    top,
    width: within(target.x + target.w + SPOT_PAD, view.width) - left,
    height: within(target.y + target.h + SPOT_PAD, view.height) - top,
  };
}
