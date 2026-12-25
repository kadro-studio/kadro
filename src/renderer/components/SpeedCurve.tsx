// The speed curve of a clip, drawn and edited in the inspector: time runs left
// to right along the clip, speed is up and down on a log scale (1× in the
// middle), and the beats of the music are marked so points can sit on them.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { RAMP_PRESETS, type RampPreset } from '../core/dynamic';
import { partnersOf } from '../core/links';
import { findClip, mediaMap } from '../core/project';
import { beatPoints, givesTimelineBeat } from '../core/rhythm';
import { cleanCurve, curveMean, curveValue, hasCurve, smoothOf, speedRange, startIndex } from '../core/speed';
import { formatTimecode, snapToFrame } from '../core/time';
import type { Clip, Project, SpeedPoint } from '../core/types';
import { useT, type I18nKey } from '../i18n';
import { openDialog } from '../store/actions';
import { useEditor } from '../store/editor';
import { setPrefs, usePrefs } from '../store/prefs';
import { absoluteCurve, applySpeedRamp, clearSpeedCurve, keptPace, setSpeedCurve, speedGroup } from '../store/speed';
import { ToggleField } from '../ui/controls';
import { openDynamic } from './DynamicDialog';

const W = 280;
const H = 124;
/** Speeds shown: a tenth to ten times, as in other editors' curve windows. */
const LO = 0.1;
const HI = 10;
const LINES = [0.25, 0.5, 1, 2, 4];

const yOf = (v: number) => H - (Math.log(Math.min(HI, Math.max(LO, v)) / LO) / Math.log(HI / LO)) * H;
const vOf = (y: number) => LO * Math.pow(HI / LO, 1 - Math.min(1, Math.max(0, y / H)));

/**
 * Closest two beat lines come in the graph (CSS px). A long clip shows only every 2nd, 4th or 8th
 * beat of the music, as the timeline thins its ticks, and none when even those come closer; a point
 * snaps only to the lines shown.
 */
const BEAT_GAP_PX = 15;
/** How near (CSS px) a dragged point has to come to a beat line to sit on it. */
const SNAP_PX = 6;
/** Where a beat line may pull a dragged point: between its neighbours (parts of the clip's length), within `reach` of the hand. */
interface Pull {
  lo: number;
  hi: number;
  reach: number;
}
/** The clip as a try of a dragged point makes it: its length and the beat lines the graph draws for it. */
type Look = (pts: SpeedPoint[]) => { duration: number; lines: number[] } | null;

/** A line with every point at one speed. */
const level = (pts: SpeedPoint[]) => pts.every((p) => Math.abs(p.v - pts[0].v) < 1e-6);

/**
 * The graph's content box on the page. The viewBox is drawn inside the svg's border (and padding),
 * so the pointer is mapped against that box: against the border box a point read about a pixel off.
 */
function contentBox(el: Element): { left: number; top: number; width: number; height: number } {
  const r = el.getBoundingClientRect();
  const s = getComputedStyle(el);
  const n = (v: string) => parseFloat(v) || 0;
  const left = n(s.borderLeftWidth) + n(s.paddingLeft);
  const top = n(s.borderTopWidth) + n(s.paddingTop);
  return {
    left: r.left + left,
    top: r.top + top,
    width: Math.max(1, r.width - left - n(s.borderRightWidth) - n(s.paddingRight)),
    height: Math.max(1, r.height - top - n(s.borderBottomWidth) - n(s.paddingBottom)),
  };
}

/**
 * The beats drawn in a graph `width` px wide and offered to a dragged point, as parts of the clip's
 * length, ascending. Each music clip gives its beats thinned as on the timeline (beatPoints: every
 * beat while they are BEAT_GAP_PX apart, else every 2nd, 4th or 8th, else none); then a beat closer
 * than that to the one before it is left out (two songs, or one song on two clips).
 */
function graphBeats(project: Project, clip: Pick<Clip, 'start' | 'duration'>, width: number): number[] {
  if (!(clip.duration > 0) || !(width > 0)) return [];
  const xs = beatPoints(project, new Set(), { pps: width / clip.duration, minPx: BEAT_GAP_PX })
    .map((t) => (t - clip.start) / clip.duration)
    .filter((x) => x > 0.001 && x < 0.999)
    .sort((a, b) => a - b);
  const gap = BEAT_GAP_PX / width;
  const out: number[] = [];
  for (const x of xs) if (out.length === 0 || x - out[out.length - 1] >= gap - 1e-9) out.push(x);
  return out;
}

/**
 * graphBeats, kept for the last clip and width asked about in each project (a project never changes): a drag works
 * out the lines of the clip it previews, and the drawing that follows takes them from here.
 */
const drawnCache = new WeakMap<Project, { start: number; duration: number; width: number; lines: number[] }>();
function drawnBeats(project: Project, clip: Pick<Clip, 'start' | 'duration'>, width: number): number[] {
  const hit = drawnCache.get(project);
  if (hit && hit.start === clip.start && hit.duration === clip.duration && hit.width === width) return hit.lines;
  const lines = graphBeats(project, clip, width);
  drawnCache.set(project, { start: clip.start, duration: clip.duration, width, lines });
  return lines;
}

/** The line of `lines` nearest to `x` within the pull's reach, between the neighbouring points. */
function nearestIn(lines: number[], x: number, pull: Pull): number | undefined {
  let near: number | undefined;
  for (const b of lines) {
    if (b < pull.lo || b > pull.hi || Math.abs(b - x) >= pull.reach) continue;
    if (near === undefined || Math.abs(b - x) < Math.abs(near - x)) near = b;
  }
  return near;
}

/**
 * A speed as the editor writes it: whole from 10×, one decimal from 1×, two below (0.25×, 2.5×, 16×). It is
 * rounded first and then written, so a speed a hair under a step reads as that step: 0.9998 is «1×», not «1.0×».
 * Float noise goes first (to six decimals, far below the steps written): a point put at 1.35× is stored as
 * 1.3499999999999999× and reads «1.4×» as 1.35 does, not «1.3×».
 */
function label(v: number): string {
  const r = Math.round(v * 1e6) / 1e6;
  return `${+r.toFixed(r >= 10 ? 0 : r >= 1 ? 1 : 2)}×`;
}

/** The slowest and the fastest speed of a curve, «0.5× – 2×»; one value when both read the same («4.9×»). */
function rangeLabel(min: number, max: number): string {
  const a = label(min);
  const b = label(max);
  return a === b ? a : `${a} – ${b}`;
}

export function SpeedCurveEditor({ clip }: { clip: Clip }) {
  const t = useT();
  const project = useEditor((s) => s.project);
  const selection = useEditor((s) => s.selection);
  const playhead = useEditor((s) => (s.playing ? -1 : s.playhead));
  // The curve of a clip on a locked track is left as it is (setSpeedCurve): its points, «Форма» and «Вирівняти» do
  // nothing there, so they are off and the hint says why.
  const locked = !!findClip(project, clip.id)?.track.locked;
  // «Під біт…» works on the selected video clip (the Dynamics window's ramp): a sound clip selected without its
  // picture (a song) has none to give it, so the button is off and says what it needs.
  const hasVideo = selection.some((id) => findClip(project, id)?.clip.type === 'video');
  const keepLength = usePrefs((p) => p.speedKeepLength);
  const snapBeats = usePrefs((p) => p.snapBeats);
  const svg = useRef<SVGSVGElement>(null);
  // While a point is dragged the picture follows the hand, not the stored curve (which is renormalised on every move).
  const [drag, setDrag] = useState<{ points: SpeedPoint[]; index: number } | null>(null);
  const [picked, setPicked] = useState<number | null>(null);
  // Everything here is drawn and edited as the viewer sees it: a smoothed clip stores k times
  // those speeds (its copy has k frames per original frame), so they are divided on the way in and
  // multiplied on the way out.
  const k = smoothOf(clip);
  const toStore = (pts: SpeedPoint[]) => (k === 1 ? pts : pts.map((p) => ({ x: p.x, v: p.v * k })));
  const stored = useMemo(() => {
    const pts = absoluteCurve(clip);
    return k === 1 ? pts : pts.map((p) => ({ x: p.x, v: p.v / k }));
  }, [clip.speed, clip.speedCurve, k]);
  // Points put on a level line make no curve yet, so the clip has nothing to keep: they wait here until one is moved.
  const [loose, setLoose] = useState<SpeedPoint[] | null>(null);
  const curved = hasCurve(clip);
  useEffect(() => {
    if (curved) setLoose(null);
  }, [curved]);
  const waiting = useMemo(() => (loose && !curved ? loose.map((p) => ({ x: p.x, v: clip.speed / k })) : null), [loose, curved, clip.speed, k]);
  const points = drag?.points ?? waiting ?? stored;
  // The graph's width on screen (CSS px), which the beat lines are thinned for; followed as the inspector is resized.
  const [plotW, setPlotW] = useState(W);
  useLayoutEffect(() => {
    const el = svg.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const measure = () => setPlotW(Math.round(contentBox(el).width));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const beats = useMemo(() => drawnBeats(project, clip, plotW), [project, clip.start, clip.duration, plotW]);
  const fps = project.settings.fps;
  const range = speedRange(clip);
  // A clip with no length has no place for the playhead (it would be drawn at NaN).
  const head = clip.duration > 0 && playhead >= clip.start && playhead <= clip.start + clip.duration ? (playhead - clip.start) / clip.duration : null;

  const at = (e: { clientX: number; clientY: number }, b = contentBox(svg.current!)) => {
    return { x: (e.clientX - b.left) / b.width, y: ((e.clientY - b.top) / b.height) * H, px: 1 / b.width };
  };

  /**
   * The clip with the points `pts`, previewed (it stays so): its length and the beat lines the graph draws for it.
   * With «keep length» off the clip's length follows its curve, so the lines move with the dragged point; the ones
   * drawn at the press are gone.
   */
  const previewed: Look = (pts) => {
    setSpeedCurve(clip.id, toStore(pts), keepLength, false);
    const p = useEditor.getState().project;
    const c = findClip(p, clip.id)?.clip;
    return c ? { duration: c.duration, lines: drawnBeats(p, c, plotW) } : null;
  };

  /**
   * The same worked out without a preview, for the tries of a snap: a preview redoes the project (and with «keep
   * length» off moves every later clip of the track), some ms per try in a long edit, and a snap may take several
   * tries. It holds where the drag moves no beats: no clip of the tracks of this clip and of its linked ones gives
   * the beat (a song, a music video) from where the first of them starts, so every line comes from music the drag
   * leaves in its place and only the clip's length moves the lines. That length is setSpeedCurve's: with «keep
   * length» on the one the clip has; off, the same part of the file at the curve's mean speed, in whole frames, while
   * every moment stays clear of the speed limits of the clip and the ones linked to it (speedGroup). Near a limit
   * setSpeedCurve clamps, and moves the length by a frame to keep every moment within it: a try there is `unsure`,
   * and that move previews its tries instead. A linked clip that keeps its own pace (keptPace) has limits of its own
   * that follow the new length: with «keep length» off there is no working out then. `holds` compares the clip
   * previewed with the points chosen against what was worked out, its length and the lines drawn; where they differ
   * the drag previews its tries from then on. Null where the drag moves beats.
   */
  const workedOut = () => {
    const s = useEditor.getState();
    const base = s.txBase ?? s.project;
    const f = findClip(base, clip.id);
    if (!f) return null;
    const c0 = f.clip;
    const from = new Map<string, number>();
    for (const x of [f, ...partnersOf(base, c0)]) from.set(x.track.id, Math.min(from.get(x.track.id) ?? Infinity, x.clip.start));
    const media = mediaMap(base);
    if (base.tracks.some((tr) => from.has(tr.id) && tr.clips.some((c) => c.start >= from.get(tr.id)! - 1e-6 && givesTimelineBeat(base, c, media)))) return null;
    const pace = keptPace(base, c0, s.linking);
    if (!keepLength && pace) return null;
    const { lo, hi } = speedGroup(base, f, s.linking, pace);
    const used = c0.duration * c0.speed;
    const lengthOf = (pts: SpeedPoint[]): number | undefined => {
      if (keepLength) return c0.duration;
      // A new array each time: the curve maths keeps a table per array (core/speed), and a try moves the point in place.
      const abs = pts.map((p) => ({ x: p.x, v: p.v * k }));
      // A level line plays at the speed it starts with (cleanCurve finds no curve in it).
      const mean = cleanCurve(abs) ? curveMean(abs) : abs[startIndex(abs)].v;
      if (Math.abs(mean - c0.speed) <= 1e-9 * c0.speed) return c0.duration;
      const exact = used / mean;
      // A whole frame moves every moment's speed by less than this part of it (the length is rounded by half a frame).
      const frame = 1 / (fps * exact);
      let slow = Infinity;
      let fast = 0;
      for (const p of abs) {
        slow = Math.min(slow, p.v);
        fast = Math.max(fast, p.v);
      }
      if (!(exact > 3 / fps) || slow * (1 - frame) <= lo || fast * (1 + frame) >= hi) return undefined;
      return snapToFrame(exact, fps);
    };
    const known = new Map<number, number[]>();
    const model = {
      unsure: false,
      look: (pts: SpeedPoint[]): { duration: number; lines: number[] } | null => {
        const duration = lengthOf(pts);
        if (duration === undefined) {
          model.unsure = true;
          return null;
        }
        let lines = known.get(duration);
        if (!lines) known.set(duration, (lines = graphBeats(base, { start: c0.start, duration }, plotW)));
        return { duration, lines };
      },
      holds: (pts: SpeedPoint[]): boolean => {
        const p = useEditor.getState().project;
        const c = findClip(p, clip.id)?.clip;
        const want = model.look(pts);
        if (!want || !c || c.start !== c0.start || c.duration !== want.duration) return false;
        const drawn = drawnBeats(p, c, plotW);
        return drawn.length === want.lines.length && drawn.every((b, i) => b === want.lines[i]);
      },
    };
    return model;
  };

  /**
   * Puts point `index` of `pts`, with the beat line `line` drawn within reach of it under the hand, onto a beat line.
   * `look` gives the clip as a try makes it (previewed, or worked out). With «keep length» on the clip keeps its
   * length and its lines stay: the point goes onto that line. Off, the clip's length follows the curve, so it
   * changes again as the point moves, and the lines with it: the point goes where it and the line agree. That is
   * found from the tries so far (the line through the last two, then halving the stretch between two on either side
   * of it): a step or two mostly, at most eight. The length is whole frames, so where no place agrees exactly (a step
   * of the length jumps the line past the point) the closest try whose time reads as the beat's frame is taken, as
   * the hint names it: one of the two places on either side of such a step does. The place must be between the
   * neighbouring points, and the line may move by less than the reach on the way; with no such place (a line that
   * moves as fast as the point, or faster, never meets it) the point stays under the hand. The last try is the place
   * taken (previewed so, when the tries are).
   */
  const ontoBeat = (pts: SpeedPoint[], index: number, line: number, pull: Pull, look: Look): void => {
    const raw = pts[index].x;
    const lo = Math.max(pull.lo, line - pull.reach);
    const hi = Math.min(pull.hi, line + pull.reach);
    type Try = { x: number; off: number; onFrame: boolean };
    // The point at x: how far it is from the nearest beat line drawn between its neighbours (parts of the length),
    // and whether its time reads as that beat's frame (the hint's timecode).
    const tryAt = (x: number): Try | null => {
      pts[index].x = x;
      const seen = look(pts);
      let near: number | undefined;
      for (const b of seen ? seen.lines : []) {
        if (b < pull.lo || b > pull.hi) continue;
        if (near === undefined || Math.abs(b - x) < Math.abs(near - x)) near = b;
      }
      if (!seen || near === undefined) return null;
      return { x, off: x - near, onFrame: Math.round(x * seen.duration * fps) === Math.round(near * seen.duration * fps) };
    };
    // A try whose time reads as its beat's frame; of two, the closer one.
    const better = (t: Try | null, than: Try | null): Try | null => (t && t.onFrame && (!than || Math.abs(t.off) < Math.abs(than.off)) ? t : than);
    let a = { x: raw, off: raw - line };
    let b = tryAt(line);
    let best = better(b, null);
    for (let i = 0; b && b.off !== 0 && i < 8; i++) {
      const across = Math.sign(a.off) !== Math.sign(b.off);
      const slope = (b.off - a.off) / (b.x - a.x);
      let to = Number.isFinite(slope) && slope !== 0 ? b.x - b.off / slope : b.x - b.off;
      // Between two tries on either side, the place is between them too.
      if (across && !(to > Math.min(a.x, b.x) && to < Math.max(a.x, b.x))) to = (a.x + b.x) / 2;
      to = Math.min(hi, Math.max(lo, to));
      if (to === b.x || to === a.x) break;
      const c = tryAt(to);
      best = better(c, best);
      if (!c) break;
      if (Math.sign(c.off) !== Math.sign(b.off)) a = b;
      // On the same side as the last try: the one on the other side stays, weighed half (so the stretch keeps closing).
      else if (across) a = { ...a, off: a.off / 2 };
      else a = b;
      b = c;
    }
    const end = best ? best.x : raw;
    if (end !== pts[index].x) tryAt(end);
  };

  const startDrag = (e: React.PointerEvent, index: number) => {
    e.preventDefault();
    e.stopPropagation();
    if (locked) return;
    const base = points.map((p) => ({ ...p }));
    setPicked(index);
    let latest = base;
    // A press that does not really move is a click: it only picks the point (its value shows in the hint).
    const x0 = e.clientX;
    const y0 = e.clientY;
    // A press lands a little off the point's centre. The point keeps that offset to the pointer while it is
    // dragged: it moves with the hand, and never jumps by the offset (under the pointer, or back from it).
    const b0 = contentBox(svg.current!);
    const dx = x0 - (b0.left + base[index].x * b0.width);
    const dy = y0 - (b0.top + (yOf(base[index].v) / H) * b0.height);
    let moved = false;
    // The snaps of this drag worked out without previewing each try (workedOut), where they can be: made at its
    // first move that may snap; null where they cannot (from then on).
    let reckon: ReturnType<typeof workedOut> | undefined;
    const move = (ev: PointerEvent) => {
      if (!moved && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 4) return;
      moved = true;
      const next = base.map((p) => ({ ...p }));
      // Where a beat line may pull the point: between its neighbours, within SNAP_PX of the pointer.
      let pull: Pull | null = null;
      // Back on the pixel it was pressed at, the point is exactly where it was, with its own values: a drag
      // that ends where it began changes nothing. (Its speed is not rounded to 0.01× there, and neither the
      // 1× line nor a beat line pulls it.)
      if (Math.abs(ev.clientX - x0) >= 0.5 || Math.abs(ev.clientY - y0) >= 0.5) {
        // Read against the graph's place at the press: the header above takes a second line in a narrow panel when
        // its range gets longer, and the graph moves down under a hand that did not move.
        const m = at({ clientX: ev.clientX - dx, clientY: ev.clientY - dy }, b0);
        let v = vOf(m.y);
        // 1× is easy to hit exactly.
        if (Math.abs(yOf(v) - yOf(1)) < 5) v = 1;
        next[index].v = Math.round(v * 100) / 100;
        if (index > 0 && index < base.length - 1) {
          next[index].x = Math.min(base[index + 1].x, Math.max(base[index - 1].x, m.x));
          if (snapBeats && !ev.altKey) pull = { lo: base[index - 1].x, hi: base[index + 1].x, reach: SNAP_PX * m.px };
        }
      }
      // The clip as it is with the point under the hand (its length too, with «keep length» off), and the nearest
      // beat line within reach as drawn for it, which the point goes onto; then the clip is previewed so. Worked out
      // where that holds (one preview), else previewed try by try.
      const raw = next[index].x;
      if (!pull) setSpeedCurve(clip.id, toStore(next), keepLength, false);
      else {
        if (reckon === undefined) reckon = workedOut();
        let done = false;
        if (reckon) {
          reckon.unsure = false;
          const here = reckon.look(next);
          const line = here ? nearestIn(here.lines, raw, pull) : undefined;
          if (line !== undefined && line !== raw) ontoBeat(next, index, line, pull, reckon.look);
          if (reckon.unsure) next[index].x = raw;
          else {
            setSpeedCurve(clip.id, toStore(next), keepLength, false);
            done = reckon.holds(next);
            // Not as worked out: this move and the rest of the drag preview each try.
            if (!done) {
              reckon = null;
              next[index].x = raw;
            }
          }
        }
        if (!done) {
          const seen = previewed(next);
          const line = seen ? nearestIn(seen.lines, raw, pull) : undefined;
          if (line !== undefined && line !== raw) ontoBeat(next, index, line, pull, previewed);
        }
      }
      latest = next;
      setDrag({ points: next, index });
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      // Nothing moved: no preview was opened and there is nothing to record.
      const saved = moved && setSpeedCurve(clip.id, toStore(latest), keepLength, true);
      // A point dragged onto the left edge hides the one there (the later point wins and its speed plays
      // from the start), so the stored curve leaves that one out, and so do the points left waiting.
      const first = saved ? startIndex(latest) : 0;
      const kept = first > 0 ? latest.slice(first) : latest;
      const waits = level(kept) && kept.length > 2;
      setLoose(waits ? kept : null);
      if (saved) {
        // The pick follows the dragged point. With no curve left and no points waiting, the editor draws
        // the plain line: its two points stand for the first and the last, a point between them is gone.
        let pick: number | null = index - first;
        if (pick < 0) pick = null;
        else if (!waits && pick > 0 && !hasCurve(findClip(useEditor.getState().project, clip.id)?.clip ?? {})) pick = pick === kept.length - 1 ? 1 : null;
        setPicked(pick);
      }
      setDrag(null);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const addPoint = (e: React.MouseEvent) => {
    if (locked) return;
    const m = at(e);
    const x = Math.min(0.995, Math.max(0.005, m.x));
    // Exactly on the line, so a new point changes nothing until it is moved.
    const next = [...points, { x, v: curveValue(points, x) }].sort((a, b) => a.x - b.x);
    setPicked(next.findIndex((p) => p.x === x));
    if (level(next)) setLoose(next);
    else setSpeedCurve(clip.id, toStore(next), keepLength, true);
  };

  const removePoint = (index: number) => {
    if (locked || index <= 0 || index >= points.length - 1) return;
    setPicked(null);
    const next = points.filter((_, i) => i !== index);
    if (level(next)) setLoose(next.length > 2 ? next : null);
    if (curved || !level(next)) setSpeedCurve(clip.id, toStore(next), keepLength, true);
  };

  const line = points.map((p) => `${(p.x * W).toFixed(1)},${yOf(p.v).toFixed(1)}`).join(' ');
  // The point the hint names. During a drag it is drawn under the hand, but named as the clip plays it previewed (the
  // stored curve, which the drop keeps): with «keep length» off the length is whole frames, which moves every speed a
  // little (a point put at 1.35× may play at 1.348×), so the hint reads after the drop what it read before. A point
  // dropped on the left edge hides the ones there (startIndex); a level line plays at the clip's speed throughout.
  let shown = picked !== null && points[picked] ? points[picked] : null;
  if (drag && shown && picked !== null) {
    const first = startIndex(drag.points);
    if (!curved) shown = { x: shown.x, v: stored[0].v };
    else if (picked >= first && stored.length === drag.points.length - first) shown = stored[picked - first];
  }

  return (
    <div className="speed-curve">
      <div className="speed-curve-head">
        <span className="field-label">{t('speed.curve')}</span>
        <span className="speed-curve-info">
          {hasCurve(clip) ? rangeLabel(range.min / k, range.max / k) : label(clip.speed / k)} · {formatTimecode(clip.duration, fps)}
        </span>
      </div>
      {/* The scale is placed against the graph, not the whole editor: the header above may wrap. */}
      <div className="speed-curve-plot">
        <svg ref={svg} className="speed-curve-graph" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" onDoubleClick={addPoint} onPointerDown={() => setPicked(null)}>
          {LINES.map((v) => (
            <line key={v} className={v === 1 ? 'one' : 'grid'} x1={0} x2={W} y1={yOf(v)} y2={yOf(v)} />
          ))}
          {beats.map((b, i) => (
            <line key={i} className="beat" x1={b * W} x2={b * W} y1={0} y2={H} />
          ))}
          {head !== null && <line className="head" x1={head * W} x2={head * W} y1={0} y2={H} />}
          <polygon className="fill" points={`0,${H} ${line} ${W},${H}`} />
          <polyline className="curve" points={line} />
          {points.map((p, i) => (
            <circle
              key={i}
              className={`pt ${picked === i ? 'picked' : ''}`}
              cx={p.x * W}
              cy={yOf(p.v)}
              r={5}
              onPointerDown={(e) => startDrag(e, i)}
              onDoubleClick={(e) => {
                e.stopPropagation();
                removePoint(i);
              }}
            />
          ))}
        </svg>
        {/* In a gutter left of the graph: no label is drawn over the curve or a point. */}
        <div className="speed-curve-scale">
          {[...LINES].reverse().map((v) => (
            <span key={v} style={{ top: `${(yOf(v) / H) * 100}%` }}>
              {label(v)}
            </span>
          ))}
        </div>
      </div>
      <span className="panel-hint" style={{ margin: 0 }}>
        {locked ? t('dyn.clipLocked') : shown ? t('speed.point', { speed: label(shown.v), at: formatTimecode(shown.x * clip.duration, fps) }) : t('speed.curveHint')}
      </span>
      <div className="row wrap">
        <select
          className="select compact"
          value=""
          title={t(locked ? 'dyn.clipLocked' : 'speed.shape')}
          disabled={locked}
          onChange={(e) => {
            if (e.target.value) applySpeedRamp(clip.id, e.target.value as RampPreset, 1, true, keepLength);
          }}
        >
          <option value="">{t('speed.shape')}…</option>
          {RAMP_PRESETS.map((r) => (
            <option key={r} value={r}>
              {t(`dyn.r.${r}` as I18nKey)}
            </option>
          ))}
        </select>
        <button className="btn small" disabled={!hasVideo} title={hasVideo ? undefined : t('dyn.needVideo')} onClick={() => openDynamic('ramp')}>
          {t('speed.onBeat')}…
        </button>
        <button
          className="btn small"
          disabled={locked || (!curved && !waiting)}
          title={locked ? t('dyn.clipLocked') : undefined}
          onClick={() => {
            setLoose(null);
            setPicked(null);
            if (curved) clearSpeedCurve(clip.id);
          }}
        >
          {t('speed.flat')}
        </button>
        {clip.type === 'video' && (
          // The test stays on the stored speeds: a smoothed clip plays its copy at about normal speed.
          <button className="btn small" disabled={range.min > 0.98} title={t(k > 1 && range.min > 0.98 ? 'enh.slowmoAlready' : 'enh.slowmoTip')} onClick={() => openDialog('slowmo')}>
            {t('enh.slowmo')}…
          </button>
        )}
      </div>
      <ToggleField label={t('speed.keepLength')} value={keepLength} onChange={(v) => setPrefs({ speedKeepLength: v })} />
    </div>
  );
}
