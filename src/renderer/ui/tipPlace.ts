/** A rectangle in window coordinates, as getBoundingClientRect gives it. */
export interface TipRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface TipSize {
  width: number;
  height: number;
}

export interface TipPlace {
  left: number;
  top: number;
  /** The hint lies under its anchor, not over it. */
  below: boolean;
}

/** Distance between the anchor and its hint. */
export const TIP_GAP = 8;
/** Free strip kept between the hint and the edge of the window. */
export const TIP_EDGE = 8;
/** An anchor this close to the top of the window gets its hint underneath, clear of the title bar. */
const TOP_ZONE = 60;

/**
 * Where a hover hint goes: centred on its anchor, over it (under it near the top of the window), and always whole
 * inside the window. Near a side edge it slides along the anchor instead of leaving the window; when it is too tall
 * for its usual side it takes the other side, or the roomier one when neither is enough. A hint larger than the
 * window keeps its top left corner in sight, where the text starts.
 */
export function placeTip(anchor: TipRect, size: TipSize, view: TipSize): TipPlace {
  const roomAbove = anchor.top - TIP_GAP - TIP_EDGE;
  const roomBelow = view.height - anchor.bottom - TIP_GAP - TIP_EDGE;
  const fitsAbove = size.height <= roomAbove;
  const fitsBelow = size.height <= roomBelow;
  let below = anchor.top < TOP_ZONE;
  if (below ? !fitsBelow : !fitsAbove) {
    if (below ? fitsAbove : fitsBelow) below = !below;
    else below = roomBelow >= roomAbove;
  }
  const maxLeft = Math.max(TIP_EDGE, view.width - TIP_EDGE - size.width);
  const maxTop = Math.max(TIP_EDGE, view.height - TIP_EDGE - size.height);
  const centred = (anchor.left + anchor.right) / 2 - size.width / 2;
  const beside = below ? anchor.bottom + TIP_GAP : anchor.top - TIP_GAP - size.height;
  return {
    left: Math.round(Math.min(maxLeft, Math.max(TIP_EDGE, centred))),
    top: Math.round(Math.min(maxTop, Math.max(TIP_EDGE, beside))),
    below,
  };
}
