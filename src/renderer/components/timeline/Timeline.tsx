import { TimelineHints } from '../Hints';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Draft } from 'immer';
import { clearRange, insertClip, trimBounds, trimEndTo, trimStartTo } from '../../core/edit';
import { edgePartners, insertGap, oneGroup, pairedLinks, partnersOf, withPartners } from '../../core/links';
import { clipAtTime, clipEnd, displayTracks, findClip, isTimeBased, mediaMap, projectDuration, tracksOfKind } from '../../core/project';
import { clipHasAudio } from '../../core/scene';
import { clamp, snapToFrame } from '../../core/time';
import type { Clip, Project, ShapeKind, Track } from '../../core/types';
import { player } from '../../engine/player';
import { useT } from '../../i18n';
import {
  addAdjustmentClip,
  addColorClip,
  addEffect,
  addMarker,
  addShapeClip,
  addOverlayClip,
  addSticker,
  addMediaClip,
  addTextClip,
  addTextFromPreset,
  addTrack,
  allLocked,
  applyFilter,
  applyLookPreset,
  applyTransition,
  closeTrackGaps,
  copySelection,
  cutSelection,
  deleteSelection,
  detachAudio,
  duplicateSelection,
  FADE_CURVES,
  freezeFrame,
  linkClips,
  openDialog,
  pasteFromClipboard,
  removeMarker,
  renameMarker,
  updateMarker,
  removeTrack,
  restoreAudio,
  reverseClip,
  selectForward,
  setFade,
  splitAllTracks,
  splitAt,
  unlinkClips,
  updateClip,
  zoomBy,
} from '../../store/actions';
import { commitPreview, previewEdit, redo, select, undo, useEditor, type Tool } from '../../store/editor';
import { startRipple, startRoll, startSlide, startSlip, type DragContext } from './toolDrags';
import type { IconName } from '../../ui/Icon';
import type { I18nKey } from '../../i18n';
import { importFiles } from '../../store/media';
import { api } from '../../api';
import { openContextMenu, type MenuEntry } from '../../ui/ContextMenu';
import { IconButton } from '../../ui/controls';
import { Icon } from '../../ui/Icon';
import { MoreMenu } from '../../ui/MoreMenu';
import { SIMPLE_MORE_TOOLBAR, SIMPLE_TOOLS } from '../../ui/simple';
import { runCommand } from '../../commands';
import { defaultAdjust, defaultChroma, defaultWheels } from '../../core/project';
import { ClipView, FadeGlyph, HEADER_W, PlayheadLine, RulerCanvas, RulerPlayhead, TrackHeader, trackHeight, TYPE_ICON } from './parts';
import { DND } from '../dnd';
import { openDynamic } from '../DynamicDialog';
import { beatPoints, beatsApart } from '../../core/rhythm';
import { clearBeats } from '../../store/beats';
import { findBeatsShown, isFindingBeats } from '../BeatControls';
import { setPrefs, usePrefs } from '../../store/prefs';
import { shortcutLabel, withShortcut } from '../../keymap';

const sc = (id: string): string | undefined => shortcutLabel(id) || undefined;

/** True when a video clip is among the selected ones (the dynamic tools then open on the speed ramp). */
function firstVideoSelected(): boolean {
  const s = useEditor.getState();
  return s.selection.some((id) => findClip(s.project, id)?.clip.type === 'video');
}

const SNAP_PX = 9;
/**
 * Beats pull edges, fade ends, markers and drops only while they are at least this far
 * apart on screen (px); closer, only every 2nd, 4th or 8th beat of a clip does, or none,
 * and where beats still come closer (a speed curve's fast part, two songs at once) only
 * those this far from the one before (10 % less, rhythm.UNEVEN_BEATS: the analysis finds
 * beats a little uneven). So one clip's evenly spaced beats pull at most 80 % of positions,
 * and any beats (of several clips, of a speed curve's fast part, uneven ones) never more
 * than 89 %. The radius stays SNAP_PX.
 */
const BEAT_GAP_EDGE = 2.5 * SNAP_PX;
/** The same for the playhead on the ruler: one clip's evenly spaced beats pull it over at most half of the ruler, any beats never over 56 %. */
const BEAT_GAP_RULER = 4 * SNAP_PX;

const MARKER_COLORS: { color: string; label: I18nKey }[] = [
  { color: '#ffb300', label: 'marker.yellow' },
  { color: '#ff5252', label: 'marker.red' },
  { color: '#69f0ae', label: 'marker.green' },
  { color: '#40c4ff', label: 'marker.blue' },
  { color: '#e040fb', label: 'marker.purple' },
  { color: '#ffffff', label: 'marker.white' },
];

/**
 * Times an edge or the playhead sticks to. Beats only as far apart as `beatGap` px allows at
 * `pps`: each clip's thinned by beat number (beatPoints), then none much closer than `beatGap`
 * to the one before (beatsApart).
 */
function snapPoints(p: Project, exclude: Set<string>, playhead: number, pps: number, beatGap = BEAT_GAP_EDGE): number[] {
  const pts = [0, playhead];
  for (const m of p.markers) pts.push(m.time);
  if (usePrefs.getState().snapBeats) {
    // A loop, not push(...): spreading a long grid into arguments overflows the stack.
    for (const time of beatsApart(beatPoints(p, exclude, { pps, minPx: beatGap }), beatGap / pps)) pts.push(time);
  }
  for (const tr of p.tracks) {
    for (const c of tr.clips) {
      if (exclude.has(c.id)) continue;
      pts.push(c.start, clipEnd(c));
    }
  }
  return pts;
}

/** Best adjustment to bring any of `edges` onto a snap point, or 0. */
function snapDelta(edges: number[], points: number[], threshold: number): { delta: number; at: number | null } {
  let best = threshold;
  let delta = 0;
  let at: number | null = null;
  for (const e of edges) {
    for (const pt of points) {
      const d = pt - e;
      if (Math.abs(d) < best) {
        best = Math.abs(d);
        delta = d;
        at = pt;
      }
    }
  }
  return { delta, at };
}

export const TOOLS: { id: Tool; icon: IconName; label: I18nKey; short?: I18nKey; command: string }[] = [
  { id: 'select', icon: 'cursor', label: 'tl.select', short: 'tl.short.select', command: 'toolSelect' },
  { id: 'forward', icon: 'forward', label: 'tool.forward', command: 'toolForward' },
  { id: 'ripple', icon: 'ripple', label: 'tool.ripple', command: 'toolRipple' },
  { id: 'roll', icon: 'roll', label: 'tool.roll', command: 'toolRoll' },
  { id: 'slip', icon: 'slip', label: 'tool.slip', command: 'toolSlip' },
  { id: 'slide', icon: 'slide', label: 'tool.slide', command: 'toolSlide' },
  { id: 'razor', icon: 'razor', label: 'tl.razor', short: 'tl.short.razor', command: 'toolRazor' },
];

/** Toolbar buttons besides the tools, each of which the user can hide. */
const TOOLBAR_ITEMS: { id: string; label: I18nKey }[] = [
  { id: 'undo', label: 'tb.undo' },
  { id: 'split', label: 'tl.split' },
  { id: 'delete', label: 'tl.delete' },
  { id: 'marker', label: 'tl.marker' },
  { id: 'voice', label: 'vo.title' },
  { id: 'montage', label: 'mt.short' },
  { id: 'dynamic', label: 'dyn.title' },
  { id: 'snap', label: 'tl.snap' },
  { id: 'link', label: 'tl.linking' },
  { id: 'tracks', label: 'tb.tracks' },
  { id: 'zoom', label: 'tb.zoom' },
];

/** Tooltip with the command's current shortcut after the name (before any ' — ' explanation). */
function tip(text: string, command: string): string {
  const k = shortcutLabel(command);
  if (!k) return text;
  const i = text.indexOf(' — ');
  return i < 0 ? `${text} (${k})` : `${text.slice(0, i)} (${k})${text.slice(i)}`;
}

/** Free space (px) left of a clip the view scrolls to; the playhead gets the same when the view follows it. */
const REVEAL_GAP = 60;
/** A clip's start counts as seen when at least this much (px) of the view is right of it. */
const REVEAL_MIN = 30;

/** Where the view (`w` px of lanes, scrolled to `scrollLeft`) has to be to show what starts at `x` px: null when it shows it already. */
export function revealLeft(x: number, scrollLeft: number, w: number): number | null {
  return x >= scrollLeft && x <= scrollLeft + w - REVEAL_MIN ? null : Math.max(0, x - REVEAL_GAP);
}

/** The same for a lane from `top` to `bottom` in a view of `h` px: by how much to scroll down (up: below 0). The top wins when the lane is higher than the view. */
export function revealDown(top: number, bottom: number, h: number): number {
  return top < 0 ? top : bottom > h ? Math.min(bottom - h, top) : 0;
}

function kindIndex(p: Project, track: Track): number {
  return tracksOfKind(p, track.kind).findIndex((tr) => tr.id === track.id);
}

/** A run of speed-ramp pieces on one track, drawn as one clip. */
export interface RampRun {
  ids: string[];
  start: number;
  end: number;
  /** The first piece (its type and name label the run). */
  clip: Clip;
}

/**
 * Pieces of one speed ramp (0.4 ramps: clips with the same link, side by side on a track) are drawn as one
 * clip: `joins` flattens the pieces' inner edges and `runs` gives each ramp one frame and label. Only clips
 * that play their source in time are pieces: stills never form a ramp, not even the linked pieces of a
 * template's ramp slot filled with a photo (its pictures, nor the sound pieces of a 0.4 ramp that carried
 * split-off sound, which then play the photo). An empty slot keeps its kind, so its ramp is still drawn.
 */
export function rampRuns(project: Project): { joins: Map<string, { l: boolean; r: boolean }>; runs: Map<string, RampRun[]> } {
  const joins = new Map<string, { l: boolean; r: boolean }>();
  const runs = new Map<string, RampRun[]>();
  const tol = 0.5 / project.settings.fps;
  const media = mediaMap(project);
  const timed = (c: Clip) => isTimeBased(c) && media.get(c.mediaId ?? '')?.kind !== 'image';
  const joined = (a: Clip | undefined, b: Clip | undefined) =>
    !!a && !!b && !!a.link && a.link === b.link && timed(a) && timed(b) && Math.abs(clipEnd(a) - b.start) <= tol;
  for (const tr of project.tracks) {
    const list = [...tr.clips].sort((a, b) => a.start - b.start);
    list.forEach((c, i) => {
      const l = joined(list[i - 1], c);
      const r = joined(c, list[i + 1]);
      if (!l && !r) return;
      joins.set(c.id, { l, r });
      const own = runs.get(tr.id) ?? [];
      if (!l) own.push({ ids: [], start: c.start, end: clipEnd(c), clip: c });
      const run = own[own.length - 1];
      run.ids.push(c.id);
      run.end = clipEnd(c);
      runs.set(tr.id, own);
    });
  }
  return { joins, runs };
}

type DragState =
  | {
      kind: 'move';
      base: Project;
      ids: string[];
      anchorId: string;
      startX: number;
      startY: number;
      moved: boolean;
      clickedSelected: boolean;
      /** Selection a plain click (without dragging) leaves: the clip and its linked partners. */
      clickIds: string[];
      dt: number;
      trackDelta: number;
    }
  /** `ids`: the clip and linked partners whose edge is at the same place, trimmed together. */
  | { kind: 'trim'; base: Project; id: string; ids: string[]; side: 'l' | 'r'; startX: number };

export function Timeline() {
  const t = useT();
  const project = useEditor((s) => s.project);
  const pps = useEditor((s) => s.pxPerSec);
  const selection = useEditor((s) => s.selection);
  const tool = useEditor((s) => s.tool);
  const snapping = useEditor((s) => s.snapping);
  const linking = useEditor((s) => s.linking);
  const runtime = useEditor((s) => s.runtime);
  const waveVersion = useEditor((s) => s.waveVersion);
  const snapLine = useEditor((s) => s.snapLine);
  const canUndo = useEditor((s) => s.past.length > 0);
  const canRedo = useEditor((s) => s.future.length > 0);
  // Tooltips show the current shortcuts.
  usePrefs((p) => p.keymap);
  // Simple mode keeps the select and razor tools, and puts rarely needed buttons into the menu at the toolbar's end.
  const simple = usePrefs((p) => p.simpleMode);
  // Toolbar buttons the user has hidden (right-click the toolbar).
  const hidden = usePrefs((p) => p.hiddenToolbar);
  const show = (id: string) => !hidden.includes(id);
  /** Whether a button stands in the toolbar itself. */
  const bar = (id: string) => show(id) && !(simple && SIMPLE_MORE_TOOLBAR.includes(id));
  // A trim tool has no button in Simple mode, but its key works: while it is in use its button is there, also one hidden
  // in full mode, so that it is seen why the mouse behaves differently.
  const showTool = (id: Tool) => (simple && !SIMPLE_TOOLS.includes(id) ? tool === id : show(`tool:${id}`));
  const toolbarMenu = (e: React.MouseEvent) => {
    // React also passes on a right-click in the open menu of the ⋯ button, which is drawn outside the toolbar.
    if (!e.currentTarget.contains(e.target as Node)) return;
    e.preventDefault();
    // Simple mode leaves out the trim tools: they have no button there to choose. "Show all" then keeps what is hidden of them.
    const tools = simple ? TOOLS.filter((x) => SIMPLE_TOOLS.includes(x.id)) : TOOLS;
    const unlisted = simple ? hidden.filter((id) => TOOLS.some((x) => id === `tool:${x.id}` && !SIMPLE_TOOLS.includes(x.id))) : [];
    const toggle = (id: string) => () => setPrefs({ hiddenToolbar: show(id) ? [...hidden, id] : hidden.filter((x) => x !== id) });
    const items: MenuEntry[] = [
      ...tools.map((x) => ({ label: t(x.short ?? x.label).split(' — ')[0], checked: show(`tool:${x.id}`), onClick: toggle(`tool:${x.id}`) })),
      { separator: true },
      ...TOOLBAR_ITEMS.map((x) => ({ label: t(x.label), checked: show(x.id), onClick: toggle(x.id) })),
      { separator: true },
      { label: t('tb.showAll'), onClick: () => setPrefs({ hiddenToolbar: unlisted }) },
    ];
    openContextMenu(e.clientX, e.clientY, items);
  };
  /** The ⋯ menu of Simple mode, in groups with a line between them; what the user has hidden is not in it either. */
  const moreItems = (): MenuEntry[] => {
    const groups: MenuEntry[][] = [
      show('marker') ? [{ label: t('tl.marker'), shortcut: sc('marker'), onClick: () => runCommand('marker') }] : [],
      [
        ...(show('snap') ? [{ label: t('tl.snap'), shortcut: sc('snapping'), checked: snapping, onClick: () => runCommand('snapping') }] : []),
        ...(show('link') ? [{ label: t('tl.linking'), shortcut: sc('linking'), checked: linking, onClick: () => runCommand('linking') }] : []),
      ],
      show('tracks')
        ? [
            { label: t('tl.addVideoTrack'), onClick: () => addTrack('video') },
            { label: t('tl.addAudioTrack'), onClick: () => addTrack('audio') },
          ]
        : [],
    ];
    return groups.filter((g) => g.length > 0).flatMap((g, i) => (i > 0 ? [{ separator: true as const }, ...g] : g));
  };
  const more = simple ? moreItems() : [];
  // What is switched off in that menu: the button then has a dot, and its tooltip names it.
  const moreOff = simple ? [show('snap') && !snapping && t('tl.snap'), show('link') && !linking && t('tl.linking')].filter(Boolean).join(', ') : '';

  const scrollRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ w: 800, scrollLeft: 0 });
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const drag = useRef<DragState | null>(null);
  const [fadeTip, setFadeTip] = useState<{ id: string; side: 'in' | 'out'; len: number } | null>(null);
  const insertOnDrop = useRef(false);
  const pendingScroll = useRef<number | null>(null);

  const duration = projectDuration(project);
  const contentW = Math.max((duration + 30) * pps, view.w - HEADER_W);
  const rows = displayTracks(project);
  const media = useMemo(() => mediaMap(project), [project]);
  const selSet = useMemo(() => new Set(selection), [selection]);
  const paired = useMemo(() => pairedLinks(project), [project]);
  // Pieces of one speed ramp (same link, side by side on a track) are drawn as one clip (rampRuns).
  const { joins, runs } = useMemo(() => rampRuns(project), [project]);
  const hasClips = project.tracks.some((tr) => tr.clips.length > 0);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const update = () => setView({ w: el.clientWidth, scrollLeft: el.scrollLeft });
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    el.addEventListener('scroll', update, { passive: true });
    return () => {
      ro.disconnect();
      el.removeEventListener('scroll', update);
    };
  }, []);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && pendingScroll.current !== null) {
      el.scrollLeft = Math.max(0, pendingScroll.current);
      pendingScroll.current = null;
    }
  }, [pps]);

  // 'kadro:revealClip' (detail: a clip's id) scrolls to the clip when its start is out of view, sent for a clip added
  // out of sight. One frame later: the clip has just been put into the project, and its lane has to be drawn first.
  useEffect(() => {
    let frame = 0;
    const reveal = (e: Event) => {
      const id = (e as CustomEvent<string>).detail;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const el = scrollRef.current;
        const s = useEditor.getState();
        const found = findClip(s.project, id);
        if (!el || !found) return;
        const left = revealLeft(found.clip.start * s.pxPerSec, el.scrollLeft, el.clientWidth - HEADER_W);
        if (left !== null) el.scrollLeft = left;
        const lane = el.querySelector(`.track-lane[data-track-id="${found.track.id}"]`)?.getBoundingClientRect();
        const ruler = el.querySelector('.tl-ruler-row')?.getBoundingClientRect();
        if (!lane || !ruler) return;
        // The ruler stays at the top of the box while the lanes scroll under it.
        const top = el.getBoundingClientRect().top + ruler.height;
        const down = revealDown(lane.top - top, lane.bottom - top, el.clientHeight - ruler.height);
        if (down !== 0) el.scrollTop += down;
      });
    };
    window.addEventListener('kadro:revealClip', reveal);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('kadro:revealClip', reveal);
    };
  }, []);

  // The mouse wheel scrolls tracks, zooms or moves through time (Preferences → Interface);
  // Ctrl swaps scrolling and zooming.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const mode = usePrefs.getState().timelineWheel;
      const zoom = mode === 'zoom' ? !e.ctrlKey && !e.shiftKey : e.ctrlKey;
      if (!zoom) {
        if (mode === 'time' && !e.shiftKey) {
          e.preventDefault();
          el.scrollLeft += e.deltaY + e.deltaX;
        }
        return;
      }
      e.preventDefault();
      const s = useEditor.getState();
      const rect = el.getBoundingClientRect();
      const x = e.clientX - rect.left - HEADER_W;
      const tAt = (x + el.scrollLeft) / s.pxPerSec;
      const next = clamp(s.pxPerSec * (e.deltaY < 0 ? 1.18 : 1 / 1.18), 2, 1200);
      // At a limit nothing changes: a place kept for the scrolling now would be used by the next zoom of another kind.
      if (next === s.pxPerSec) return;
      pendingScroll.current = tAt * next - x;
      useEditor.setState({ pxPerSec: next });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  const timeAt = useCallback(
    (clientX: number): number => {
      const el = scrollRef.current!;
      const rect = el.getBoundingClientRect();
      return Math.max(0, (clientX - rect.left + el.scrollLeft - HEADER_W) / pps);
    },
    [pps],
  );

  // -------------------------------------------------------------------------
  // Ruler scrubbing

  const onRulerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    player.pause();
    // Alt scrubs without snapping, as it moves and trims; pressed or let go mid-scrub, it counts from the next move.
    const seekTo = (x: number, free: boolean) => {
      const s = useEditor.getState();
      let tt = timeAt(x);
      if (s.snapping && !free) {
        const { delta } = snapDelta([tt], snapPoints(s.project, new Set(), -1, pps, BEAT_GAP_RULER), SNAP_PX / pps);
        tt += delta;
      }
      player.seek(tt);
    };
    seekTo(e.clientX, e.altKey);
    const move = (ev: PointerEvent) => seekTo(ev.clientX, ev.altKey);
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  // -------------------------------------------------------------------------
  // Clip move / trim

  const applyMove = (d: Draft<Project>, st: Extract<DragState, { kind: 'move' }>, final: boolean, insert = false) => {
    const fps = st.base.settings.fps;
    // Only clips of the dragged clip's kind change tracks; the others just shift in time.
    const anchorKind = findClip(st.base, st.anchorId)?.track.kind;
    const moved: { clip: Draft<Clip>; target: Draft<Track> }[] = [];
    for (const id of st.ids) {
      const from = d.tracks.find((tr) => tr.clips.some((c) => c.id === id));
      if (!from) continue;
      const idx = from.clips.findIndex((c) => c.id === id);
      const [clip] = from.clips.splice(idx, 1);
      clip.start = Math.max(0, snapToFrame(clip.start + st.dt, fps));
      const kindTracks = d.tracks.filter((tr) => tr.kind === from.kind);
      const ki = kindTracks.indexOf(from);
      const delta = from.kind === anchorKind ? st.trackDelta : 0;
      const target = kindTracks[ki + delta] ?? from;
      moved.push({ clip, target });
    }
    const movedIds = new Set(st.ids);
    if (final && insert && moved.length) {
      // Insert edit: the moved block opens room on its tracks (and on tracks of linked partners).
      const t0 = Math.min(...moved.map((m) => m.clip.start));
      const t1 = Math.max(...moved.map((m) => clipEnd(m.clip)));
      insertGap(d, moved.map((m) => m.target.id), t0, t1 - t0, 1 / fps, useEditor.getState().linking);
    }
    for (const { clip, target } of moved) {
      if (final && !insert) clearRange(target, clip.start, clipEnd(clip), movedIds);
      insertClip(target, clip);
    }
  };

  const applyTrim = (d: Draft<Project>, st: Extract<DragState, { kind: 'trim' }>, newEdge: number) => {
    for (const id of st.ids) {
      const clip = d.tracks.flatMap((x) => x.clips).find((c) => c.id === id);
      if (!clip) continue;
      if (st.side === 'l') trimStartTo(clip, newEdge);
      else trimEndTo(clip, newEdge);
    }
  };

  const toolContext = (): DragContext => ({
    media,
    snap: (time, exclude) => {
      const s = useEditor.getState();
      if (!s.snapping) return { time, at: null };
      const { delta, at } = snapDelta([time], snapPoints(s.project, exclude, s.playhead, s.pxPerSec), SNAP_PX / s.pxPerSec);
      return { time: time + delta, at };
    },
  });

  // Rubber-band selection on empty lane space; a plain click moves the playhead.
  const [marquee, setMarquee] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const onLanePointerDown = (e: React.PointerEvent, track: Track) => {
    if (e.button !== 0 || e.target !== e.currentTarget) return;
    const s = useEditor.getState();
    if (s.tool === 'forward') {
      const ids = selectForward(timeAt(e.clientX), e.shiftKey ? track.id : undefined);
      if (ids.length) startMove(e, ids, ids[0], false);
      return;
    }
    const x0 = e.clientX;
    const y0 = e.clientY;
    const additive = e.shiftKey || e.ctrlKey;
    const baseSel = additive ? s.selection : [];
    let moved = false;
    const onMove = (ev: PointerEvent) => {
      if (!moved && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 4) return;
      moved = true;
      const left = Math.min(x0, ev.clientX);
      const top = Math.min(y0, ev.clientY);
      const right = Math.max(x0, ev.clientX);
      const bottom = Math.max(y0, ev.clientY);
      setMarquee({ x: left, y: top, w: right - left, h: bottom - top });
      const t0 = timeAt(left);
      const t1 = timeAt(right);
      const p = useEditor.getState().project;
      const hit: string[] = [];
      document.querySelectorAll<HTMLElement>('.track-lane[data-track-id]').forEach((lane) => {
        const r = lane.getBoundingClientRect();
        if (r.bottom < top || r.top > bottom) return;
        const tr = p.tracks.find((x) => x.id === lane.dataset.trackId);
        if (!tr || tr.locked) return;
        for (const c of tr.clips) if (c.start < t1 && clipEnd(c) > t0) hit.push(c.id);
      });
      select([...new Set([...baseSel, ...hit])]);
    };
    const onUp = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      setMarquee(null);
      if (!moved) {
        select([]);
        player.pause();
        player.seek(timeAt(ev.clientX));
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const onClipPointerDown = (e: React.PointerEvent, clip: Clip, part: 'body' | 'l' | 'r') => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const s = useEditor.getState();
    const found = findClip(s.project, clip.id);
    if (!found || found.track.locked) return;

    // Linked clips (a video and its sound) go together; Alt picks just this one.
    const linked = s.linking && !e.altKey;
    const group = (id: string) => (linked ? withPartners(s.project, [id]) : [id]);

    if (s.tool === 'razor') {
      let tt = snapToFrame(timeAt(e.clientX), s.project.settings.fps);
      if (s.snapping && Math.abs(tt - s.playhead) * pps < SNAP_PX) tt = s.playhead;
      if (e.shiftKey) splitAllTracks(tt);
      else splitAt(tt, [clip.id], linked);
      return;
    }

    // Advanced tools handle the gesture themselves; otherwise fall through to select/move/trim.
    const tools = toolContext();
    if (part !== 'body' && s.tool === 'ripple') {
      select(group(clip.id));
      startRipple(e, clip.id, part, tools);
      return;
    }
    if (part !== 'body' && s.tool === 'roll') {
      select(group(clip.id));
      if (startRoll(e, clip.id, part, tools)) return;
    }
    if (part === 'body' && s.tool === 'slip') {
      select(group(clip.id));
      if (startSlip(e, clip.id, tools)) return;
    }
    if (part === 'body' && s.tool === 'slide') {
      select(group(clip.id));
      startSlide(e, clip.id, tools);
      return;
    }

    const additive = e.shiftKey || e.ctrlKey || e.metaKey;
    const wasSelected = s.selection.includes(clip.id);
    let ids = s.selection;
    if (s.tool === 'forward' && part === 'body') {
      ids = selectForward(clip.start, e.shiftKey ? found.track.id : undefined);
    } else if (additive) {
      const g = group(clip.id);
      ids = wasSelected ? s.selection.filter((x) => !g.includes(x)) : [...s.selection, ...g.filter((x) => !s.selection.includes(x))];
      select(ids);
      if (wasSelected) return;
    } else if (!wasSelected) {
      ids = group(clip.id);
      select(ids);
    }

    if (part === 'body') {
      startMove(e, ids, clip.id, wasSelected && !additive, group(clip.id));
    } else {
      select(group(clip.id));
      // A partner on a locked track is left as it is, as the ripple and roll tools leave it (toolDrags.ts).
      const together = linked ? edgePartners(s.project, clip, part).filter((x) => !x.track.locked).map((x) => x.clip.id) : [];
      beginDrag({ kind: 'trim', base: s.project, id: clip.id, ids: [clip.id, ...together], side: part, startX: e.clientX });
    }
  };

  // A double-click on a clip's body with the Selection tool pauses and moves the playhead to the clip's start (a ramp's
  // piece: the start of the whole ramp, drawn as one clip). Only on the clip itself: its trim edges and fade handles
  // (the children that take the pointer) keep their own gestures. Locked tracks too: it only moves the playhead.
  const onClipDoubleClick = (e: React.MouseEvent, clip: Clip) => {
    if (e.button !== 0 || e.target !== e.currentTarget || e.shiftKey || e.ctrlKey || e.metaKey) return;
    const s = useEditor.getState();
    if (s.tool !== 'select') return;
    const found = findClip(s.project, clip.id);
    if (!found) return;
    const run = runs.get(found.track.id)?.find((r) => r.ids.includes(clip.id));
    player.pause();
    player.seek(run ? run.start : found.clip.start);
  };

  // Fades: drag a top corner of a clip, like in Vegas. Linked partners with the same edge fade too, not on locked tracks.
  const onFadeDown = (e: React.PointerEvent, clip: Clip, side: 'in' | 'out') => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const s = useEditor.getState();
    const found = findClip(s.project, clip.id);
    if (!found || found.track.locked) return;
    const linked = s.linking && !e.altKey;
    const partners = linked ? edgePartners(s.project, clip, side === 'in' ? 'l' : 'r').filter((x) => !x.track.locked) : [];
    const ids = [clip.id, ...partners.map((x) => x.clip.id)];
    if (!s.selection.includes(clip.id)) select(linked ? withPartners(s.project, [clip.id]) : [clip.id]);
    player.pause();
    const base = s.project;
    const fps = base.settings.fps;
    const x0 = e.clientX;
    const len0 = side === 'in' ? clip.fadeIn : clip.fadeOut;
    const room = (c: Clip) => Math.max(0, c.duration - (side === 'in' ? c.fadeOut : c.fadeIn));
    const max = Math.min(...ids.map((id) => room(findClip(base, id)?.clip ?? clip)));
    const points = snapPoints(base, new Set(ids), s.playhead, s.pxPerSec);
    let moved = false;
    const onMove = (ev: PointerEvent) => {
      if (!moved && Math.abs(ev.clientX - x0) < 2) return;
      moved = true;
      const st = useEditor.getState();
      const dx = (ev.clientX - x0) / st.pxPerSec;
      let len = side === 'in' ? len0 + dx : len0 - dx;
      let at: number | null = null;
      if (st.snapping && !ev.altKey) {
        // The inner end of the fade snaps to the playhead, markers and other clips' edges.
        const edge = side === 'in' ? clip.start + len : clipEnd(clip) - len;
        const snap = snapDelta([edge], points, SNAP_PX / st.pxPerSec);
        if (snap.at !== null) {
          len += side === 'in' ? snap.delta : -snap.delta;
          at = snap.at;
        }
      }
      len = clamp(snapToFrame(len, fps), 0, max);
      previewEdit((d) => {
        for (const c of d.tracks.flatMap((x) => x.clips)) {
          if (!ids.includes(c.id)) continue;
          if (side === 'in') c.fadeIn = len;
          else c.fadeOut = len;
        }
      });
      setFadeTip({ id: clip.id, side, len });
      useEditor.setState({ snapLine: at });
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      setFadeTip(null);
      useEditor.setState({ snapLine: null });
      if (moved) commitPreview();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const startMove = (e: React.PointerEvent, ids: string[], anchorId: string, clickedSelected: boolean, clickIds: string[] = [anchorId]) => {
    const s = useEditor.getState();
    const editable = ids.filter((id) => {
      const f = findClip(s.project, id);
      return f && !f.track.locked;
    });
    beginDrag({
      kind: 'move',
      base: s.project,
      ids: editable,
      anchorId,
      startX: e.clientX,
      startY: e.clientY,
      moved: false,
      clickedSelected,
      clickIds,
      dt: 0,
      trackDelta: 0,
    });
  };

  const beginDrag = (state: DragState) => {
    drag.current = state;
    const onMove = (ev: PointerEvent) => {
      const st = drag.current;
      if (!st) return;
      const state = useEditor.getState();
      const threshold = SNAP_PX / state.pxPerSec;
      if (st.kind === 'move') {
        if (!st.moved && Math.hypot(ev.clientX - st.startX, ev.clientY - st.startY) < 4) return;
        st.moved = true;
        let dt = (ev.clientX - st.startX) / state.pxPerSec;
        const clips = st.ids.map((id) => findClip(st.base, id)!).filter(Boolean);
        const minStart = Math.min(...clips.map((f) => f.clip.start));
        const maxEnd = Math.max(...clips.map((f) => clipEnd(f.clip)));
        if (minStart + dt < 0) dt = -minStart;
        let at: number | null = null;
        if (state.snapping && !ev.altKey) {
          const snap = snapDelta([minStart + dt, maxEnd + dt], snapPoints(st.base, new Set(st.ids), state.playhead, state.pxPerSec), threshold);
          dt += snap.delta;
          at = snap.at;
        }
        // Vertical: move between tracks of the same kind.
        const anchor = findClip(st.base, st.anchorId);
        let trackDelta = 0;
        const hovered = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('[data-track-id]') as HTMLElement | null;
        const hoveredTrack = hovered ? st.base.tracks.find((tr) => tr.id === hovered.dataset.trackId) : undefined;
        if (anchor && hoveredTrack && hoveredTrack.kind === anchor.track.kind && !hoveredTrack.locked) {
          trackDelta = kindIndex(st.base, hoveredTrack) - kindIndex(st.base, anchor.track);
          // Keep every moved clip on an existing track.
          for (const f of clips) {
            if (f.track.kind !== anchor.track.kind) continue;
            const list = tracksOfKind(st.base, f.track.kind);
            const idx = list.indexOf(f.track) + trackDelta;
            if (idx < 0 || idx >= list.length || list[idx].locked) {
              trackDelta = 0;
              break;
            }
          }
        }
        st.dt = dt;
        st.trackDelta = trackDelta;
        previewEdit((d) => applyMove(d, st, false));
        useEditor.setState({ snapLine: at });
      } else {
        const f = findClip(st.base, st.id);
        if (!f) return;
        const minLen = 1 / st.base.settings.fps;
        // Linked partners trimmed along can narrow how far the edge may go.
        const bounds = st.ids.map((id) => {
          const g = findClip(st.base, id) ?? f;
          return trimBounds(g.track, g.clip, g.clip.mediaId ? media.get(g.clip.mediaId) : undefined, minLen);
        });
        const b = {
          minStart: Math.max(...bounds.map((x) => x.minStart)),
          maxEnd: Math.min(...bounds.map((x) => x.maxEnd)),
          maxStartForMin: Math.min(...bounds.map((x) => x.maxStartForMin)),
          minEndForMin: Math.max(...bounds.map((x) => x.minEndForMin)),
        };
        const dt = (ev.clientX - st.startX) / state.pxPerSec;
        let edge = st.side === 'l' ? f.clip.start + dt : clipEnd(f.clip) + dt;
        let at: number | null = null;
        if (state.snapping && !ev.altKey) {
          const snap = snapDelta([edge], snapPoints(st.base, new Set(st.ids), state.playhead, state.pxPerSec), threshold);
          edge += snap.delta;
          at = snap.at;
        }
        edge = snapToFrame(edge, st.base.settings.fps);
        edge = st.side === 'l' ? clamp(edge, b.minStart, b.maxStartForMin) : clamp(edge, b.minEndForMin, b.maxEnd);
        previewEdit((d) => applyTrim(d, st, edge));
        useEditor.setState({ snapLine: at });
      }
    };

    const onUp = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      insertOnDrop.current = ev.ctrlKey || ev.metaKey;
      const st = drag.current;
      drag.current = null;
      if (!st) return;
      if (st.kind === 'move') {
        if (!st.moved) {
          if (st.clickedSelected) select(st.clickIds);
          return;
        }
        // Ctrl on release: insert edit (push clips right) instead of overwriting.
        commitPreview((d) => applyMove(d, st, true, insertOnDrop.current));
      } else {
        commitPreview();
      }
      useEditor.setState({ snapLine: null });
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  // -------------------------------------------------------------------------
  // Markers: click seeks, drag moves, double-click renames.

  const onMarkerDown = (e: React.PointerEvent, id: string) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const base = useEditor.getState().project;
    const marker = base.markers.find((m) => m.id === id);
    if (!marker) return;
    player.pause();
    player.seek(marker.time);
    const x0 = e.clientX;
    let moved = false;
    let time = marker.time;
    const place = (d: Draft<Project>) => {
      const m = d.markers.find((x) => x.id === id);
      if (m) m.time = time;
    };
    // The playhead follows the marker, so it is not a snap point here.
    const points = snapPoints(base, new Set(), -1, useEditor.getState().pxPerSec).concat(base.markers.filter((m) => m.id !== id).map((m) => m.time));
    const onMove = (ev: PointerEvent) => {
      if (!moved && Math.abs(ev.clientX - x0) < 3) return;
      moved = true;
      const s = useEditor.getState();
      time = Math.max(0, marker.time + (ev.clientX - x0) / s.pxPerSec);
      let at: number | null = null;
      if (s.snapping && !ev.altKey) {
        const snap = snapDelta([time], points, SNAP_PX / s.pxPerSec);
        time += snap.delta;
        at = snap.at;
      }
      time = snapToFrame(time, base.settings.fps);
      previewEdit(place);
      useEditor.setState({ snapLine: at });
      player.seek(time);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      if (moved) {
        commitPreview((d) => {
          place(d);
          d.markers.sort((a, b) => a.time - b.time);
        });
      }
      useEditor.setState({ snapLine: null });
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const markerMenu = (e: React.MouseEvent, id: string) => {
    e.preventDefault();
    e.stopPropagation();
    const m = useEditor.getState().project.markers.find((x) => x.id === id);
    if (!m) return;
    openContextMenu(e.clientX, e.clientY, [
      { label: `${t('marker.rename')}…`, onClick: () => void renameMarker(id) },
      { separator: true },
      ...MARKER_COLORS.map((c) => ({
        label: t(c.label),
        swatch: c.color,
        checked: m.color.toLowerCase() === c.color,
        onClick: () => updateMarker(id, { color: c.color }),
      })),
      { separator: true },
      { label: t('tl.deleteMarker'), onClick: () => removeMarker(id) },
    ]);
  };

  // -------------------------------------------------------------------------
  // Context menus

  const clipMenu = (e: React.MouseEvent, clip: Clip) => {
    e.preventDefault();
    e.stopPropagation();
    const s = useEditor.getState();
    if (!s.selection.includes(clip.id)) select(s.linking ? withPartners(s.project, [clip.id]) : [clip.id]);
    const at = timeAt(e.clientX);
    const playheadInside = s.playhead > clip.start && s.playhead < clipEnd(clip);
    const hasAudio = clip.type === 'video' && clipHasAudio(clip, media);
    const items: MenuEntry[] = [];
    // Right-click on a fade: its curve, like Vegas's Fade Type.
    const local = at - clip.start;
    const fadeSide = clip.fadeIn > 0 && local <= clip.fadeIn ? 'in' : clip.fadeOut > 0 && local >= clip.duration - clip.fadeOut ? 'out' : null;
    if (fadeSide) {
      const current = (fadeSide === 'in' ? clip.fadeInCurve : clip.fadeOutCurve) ?? 'linear';
      items.push({ label: t(fadeSide === 'in' ? 'fade.curveIn' : 'fade.curveOut'), disabled: true, onClick: () => undefined });
      for (const curve of FADE_CURVES) {
        items.push({
          label: t(`fade.${curve}` as I18nKey),
          glyph: <FadeGlyph curve={curve} out={fadeSide === 'out'} />,
          checked: current === curve,
          onClick: () => setFade(clip.id, fadeSide, { curve }),
        });
      }
      items.push({ label: t('fade.remove'), onClick: () => setFade(clip.id, fadeSide, { len: 0 }) }, { separator: true });
    }
    const selection = useEditor.getState().selection;
    // A right-click selects a clip on a locked track too (it can be copied, its beat found). An entry that would change it
    // then only says why it cannot: without this it would go on with the linked clip alone, or with another clip at the
    // playhead. With several clips selected, those on unlocked tracks are changed as before.
    const several = selection.length > 1 && !(s.linking && oneGroup(s.project, selection));
    const onSelection = (run: () => void) => () => void (allLocked(several ? selection : [clip.id]) || run());
    const onClip = (run: () => void) => () => void (allLocked([clip.id]) || run());
    items.push(
      { label: t('ctx.split'), shortcut: sc('split'), onClick: () => splitAt(playheadInside ? s.playhead : at, [clip.id]) },
      { label: t('ctx.copy'), shortcut: sc('copy'), onClick: copySelection },
      { label: t('ctx.cut'), shortcut: sc('cut'), onClick: onSelection(cutSelection) },
      { label: t('ctx.paste'), shortcut: sc('paste'), onClick: () => void pasteFromClipboard(at) },
      { label: t('ctx.duplicate'), shortcut: sc('duplicate'), onClick: onSelection(duplicateSelection) },
      { label: `${t('menu.pasteAttrs')}…`, shortcut: sc('pasteAttrs'), onClick: onSelection(() => openDialog('paste-attrs')), disabled: !s.clipboard },
    );
    if (hasAudio) items.push({ label: t('ctx.detachAudio'), shortcut: sc('detachAudio'), onClick: () => detachAudio(clip.id) });
    if (clip.type === 'video' && clip.detached && partnersOf(s.project, clip).length === 0) {
      items.push({ label: t('link.restore'), onClick: () => restoreAudio(clip.id) });
    }
    if (partnersOf(s.project, clip).length) items.push({ label: t('link.unlink'), shortcut: sc('unlinkClips'), onClick: () => unlinkClips([clip.id]) });
    if (selection.length > 1 && !oneGroup(s.project, selection)) {
      items.push({ label: t('link.link'), shortcut: sc('linkClips'), onClick: () => linkClips(selection) });
    }
    if (clip.type !== 'audio') items.push({ label: `${t('dyn.title')}…`, onClick: () => openDynamic(clip.type === 'video' ? 'ramp' : 'camera') });
    if (clip.type === 'video') {
      items.push({ label: t('tool.freeze'), shortcut: sc('freeze'), onClick: onClip(() => void freezeFrame()) }, { label: `${t('ai.heroTitle')}…`, onClick: onClip(() => openDialog('ai-hero')) });
    }
    if (clip.type === 'video' || clip.type === 'audio') items.push({ label: t('tool.reverse'), shortcut: sc('reverse'), onClick: () => void reverseClip(clip.id) });
    if (clip.type === 'video') {
      items.push(
        { label: `${t('enh.stabilize')}…`, onClick: () => openDialog('stabilize') },
        { label: `${t('enh.scenes')}…`, onClick: () => openDialog('scenes') },
      );
    }
    if (hasAudio || clip.type === 'audio') {
      items.push(
        { label: `${t('enh.denoise')}…`, onClick: () => openDialog('denoise') },
        { label: `${t('enh.loudness')}…`, onClick: () => openDialog('loudness') },
        { label: `${t('enh.beats')}…`, onClick: () => openDialog('beats') },
        { label: `${t('enh.duck')}…`, onClick: () => openDialog('duck') },
      );
      const sound = clip.mediaId ? s.project.media.find((m) => m.id === clip.mediaId) : undefined;
      if (sound?.path) {
        // While its beat is being found, the item waits: a removal then would be undone when the search ends.
        const finding = isFindingBeats(sound.id);
        items.push(sound.beats ? { label: t('beat.remove'), onClick: () => clearBeats(sound.id), disabled: finding } : { label: t('beat.find'), onClick: () => void findBeatsShown(sound.id), disabled: finding });
      }
    }
    if (clip.type === 'video' || clip.type === 'image') items.push({ label: `${t('ai.bgTitle')}…`, onClick: () => openDialog('ai-bg') });
    if (hasAudio || clip.type === 'audio') items.push({ label: `${t('ai.subsTitle')}…`, onClick: () => openDialog('ai-subs') });
    if (clip.transition.type !== 'none') {
      items.push({ label: t('ctx.removeTransition'), onClick: onClip(() => updateClip(clip.id, (c) => void (c.transition.type = 'none'))) });
    }
    if (clip.type !== 'audio') {
      items.push({
        label: t('ctx.resetEffects'),
        onClick: onClip(() =>
          updateClip(clip.id, (c) => {
            c.adjust = defaultAdjust();
            c.wheels = defaultWheels();
            c.curves = null;
            c.hsl = null;
            c.lut = null;
            c.filter = { id: 'none', amount: 100 };
            c.chroma = defaultChroma();
            c.effects = [];
          }),
        ),
      });
    }
    items.push(
      { separator: true },
      { label: t('ctx.delete'), shortcut: sc('delete'), onClick: onSelection(() => deleteSelection(false)) },
      { label: t('ctx.rippleDelete'), shortcut: sc('rippleDelete'), onClick: onSelection(() => deleteSelection(true)) },
    );
    openContextMenu(e.clientX, e.clientY, items);
  };

  const laneMenu = (e: React.MouseEvent, track: Track) => {
    e.preventDefault();
    const at = timeAt(e.clientX);
    const s = useEditor.getState();
    openContextMenu(e.clientX, e.clientY, [
      { label: t('ctx.paste'), shortcut: sc('paste'), onClick: () => void pasteFromClipboard(at) },
      { label: t('tl.marker'), onClick: () => addMarker(at) },
      { separator: true },
      { label: t('tl.addVideoTrack'), onClick: () => addTrack('video') },
      { label: t('tl.addAudioTrack'), onClick: () => addTrack('audio') },
      { label: t('ctx.closeGaps'), onClick: () => closeTrackGaps(track.id), disabled: track.locked },
      {
        label: t('tl.deleteTrack'),
        onClick: () => removeTrack(track.id),
        disabled: track.locked || tracksOfKind(s.project, track.kind).length <= 1,
      },
    ]);
  };

  // -------------------------------------------------------------------------
  // Drag & drop from panels and the file system

  const acceptsDrop = (e: React.DragEvent) => {
    const types = e.dataTransfer.types;
    return Object.values(DND).some((k) => types.includes(k)) || types.includes('Files');
  };

  const handleDrop = async (e: React.DragEvent, track: Track | null) => {
    e.preventDefault();
    setDropTarget(null);
    const s = useEditor.getState();
    const fps = s.project.settings.fps;
    let time = snapToFrame(timeAt(e.clientX), fps);
    if (s.snapping) {
      const { delta } = snapDelta([time], snapPoints(s.project, new Set(), s.playhead, pps), SNAP_PX / pps);
      time = snapToFrame(time + delta, fps);
    }
    const dt = e.dataTransfer;
    // Ctrl while dropping: insert edit (push later clips right) instead of overwrite.
    const insert = !!track && (e.ctrlKey || e.metaKey);
    const opts = { trackId: track?.id, time, overwrite: !!track && !insert, insert, newTrack: !track };
    const mediaId = dt.getData(DND.media);
    const textId = dt.getData(DND.text);
    const transition = dt.getData(DND.transition);
    const filter = dt.getData(DND.filter);
    const color = dt.getData(DND.color);
    const effect = dt.getData(DND.effect);
    const element = dt.getData(DND.element);
    if (element) {
      const el = JSON.parse(element) as
        | { kind: 'adjustment' }
        | { kind: 'shape'; shape: ShapeKind }
        | { kind: 'overlay'; id: string }
        | { kind: 'sticker'; emoji: string };
      const where = track?.kind === 'video' ? opts : { time, newTrack: !track };
      if (el.kind === 'adjustment') addAdjustmentClip(where);
      else if (el.kind === 'overlay') addOverlayClip(el.id, where);
      else if (el.kind === 'sticker') addSticker(el.emoji, where);
      else addShapeClip(el.shape, where);
      return;
    }
    if (effect && track) {
      const target = clipAtTime(track, timeAt(e.clientX));
      if (target) {
        addEffect([target.id], effect);
        select([target.id]);
      }
      return;
    }
    const textOpts = track?.kind === 'video' ? opts : { time, newTrack: !track };
    if (mediaId) addMediaClip(mediaId, opts);
    else if (textId.startsWith('my:')) addTextFromPreset(textId.slice(3), textOpts);
    else if (textId) addTextClip(textId, textOpts);
    else if (color) addColorClip(color, track?.kind === 'video' ? opts : { time, newTrack: !track });
    else if (transition || filter) {
      if (!track) return;
      const target = clipAtTime(track, timeAt(e.clientX));
      if (!target) return;
      if (transition) applyTransition(target.id, transition);
      else if (filter.startsWith('my:')) void applyLookPreset([target.id], filter.slice(3));
      else applyFilter([target.id], filter);
      select([target.id]);
    } else if (dt.files.length > 0) {
      const paths = [...dt.files].map((f) => api.getPathForFile(f)).filter(Boolean);
      const assets = await importFiles(paths);
      let at = time;
      for (const a of assets) {
        addMediaClip(a.id, { trackId: track?.id, time: at, overwrite: !!track, newTrack: !track });
        const added = useEditor.getState().selection[0];
        const f = added ? findClip(useEditor.getState().project, added) : null;
        if (f) at = clipEnd(f.clip);
      }
    }
  };

  const laneDragProps = (track: Track | null, key: string) => ({
    onDragOver: (e: React.DragEvent) => {
      if (!acceptsDrop(e) || track?.locked) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      if (dropTarget !== key) setDropTarget(key);
    },
    onDragLeave: (e: React.DragEvent) => {
      if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node)) setDropTarget(null);
    },
    onDrop: (e: React.DragEvent) => {
      e.stopPropagation();
      void handleDrop(e, track);
    },
  });

  // -------------------------------------------------------------------------

  const s = useEditor.getState;
  return (
    <div className="timeline">
      <div className={simple ? 'tl-toolbar is-simple' : 'tl-toolbar'} onContextMenu={toolbarMenu} title={t('tb.customizeHint')}>
        {TOOLS.filter((x) => showTool(x.id)).map((x) => (
          <IconButton key={x.id} icon={x.icon} title={tip(t(x.label), x.command)} label={x.short && t(x.short)} current={tool === x.id} onClick={() => useEditor.setState({ tool: x.id })} />
        ))}
        <div className="sep" />
        {show('undo') && <IconButton icon="undo" title={withShortcut(t('menu.undo'), 'undo')} disabled={!canUndo} onClick={undo} />}
        {show('undo') && <IconButton icon="redo" title={withShortcut(t('menu.redo'), 'redo')} disabled={!canRedo} onClick={redo} />}
        <div className="sep" />
        {show('split') && <IconButton icon="scissors" className="keep-label" label={t('tl.split')} title={withShortcut(t('tl.split'), 'split')} onClick={() => splitAt(s().playhead)} />}
        {show('delete') && <IconButton icon="trash" className="keep-label" label={t('tl.delete')} title={withShortcut(t('tl.delete'), 'delete')} disabled={selection.length === 0} onClick={() => runCommand('delete')} />}
        {bar('marker') && <IconButton icon="marker" label={t('tl.short.marker')} title={withShortcut(t('tl.marker'), 'marker')} onClick={() => addMarker()} />}
        {show('voice') && <IconButton icon="mic" title={t('vo.title')} onClick={() => openDialog('voiceover')} />}
        {show('montage') && <IconButton icon="wand" title={t('mt.tip')} onClick={() => openDialog('autoMontage')} />}
        {show('dynamic') && <IconButton icon="zap" title={t('dyn.tip')} onClick={() => openDynamic(firstVideoSelected() ? 'ramp' : 'camera')} />}
        {!simple && <div className="sep" />}
        {bar('snap') && <IconButton icon="magnet" label={t('tl.short.snap')} title={withShortcut(t('tl.snap'), 'snapping')} active={snapping} onClick={() => useEditor.setState({ snapping: !snapping })} />}
        {bar('link') && <IconButton icon="link" title={withShortcut(t('tl.linkingTip'), 'linking')} active={linking} onClick={() => useEditor.setState({ linking: !linking })} />}
        <div className="spacer" />
        {bar('tracks') && <IconButton icon="film" title={t('tl.addVideoTrack')} onClick={() => addTrack('video')} />}
        {bar('tracks') && <IconButton icon="music" title={t('tl.addAudioTrack')} onClick={() => addTrack('audio')} />}
        <div className="sep" />
        {show('zoom') && (
          <>
            <IconButton icon="minus" title={withShortcut(t('tl.zoomOut'), 'zoomOut')} onClick={() => zoomBy(1 / 1.4)} />
            <input
              type="range"
              className="tl-zoom"
              min={0}
              max={100}
              step={0.5}
              value={(Math.log(pps / 2) / Math.log(600)) * 100}
              onChange={(e) => useEditor.setState({ pxPerSec: 2 * Math.pow(600, Number(e.target.value) / 100) })}
            />
            <IconButton icon="plus" title={withShortcut(t('tl.zoomIn'), 'zoomIn')} onClick={() => zoomBy(1.4)} />
          </>
        )}
        <IconButton icon="fit" label={t('tl.short.fit')} title={withShortcut(t('tl.fit'), 'zoomFit')} onClick={() => runCommand('zoomFit')} />
        {more.length > 0 && (
          <MoreMenu items={more} label={t('simple.moreTools')} title={moreOff ? t('simple.moreToolsOff', { list: moreOff }) : undefined} mark={!!moreOff} place="below" />
        )}
      </div>
      <div
        className={`tl-scroll tool-${tool}`}
        ref={scrollRef}
        onPointerDown={(e) => {
          if (e.button === 0 && e.target === e.currentTarget) select([]);
        }}
      >
        <div className="tl-inner" style={{ width: HEADER_W + contentW }}>
          <div className="tl-ruler-row">
            <div className="tl-corner" style={{ width: HEADER_W }}>
              <Icon name="layers" size={14} />
            </div>
            <div className="tl-ruler" style={{ width: contentW }} onPointerDown={onRulerDown}>
              <RulerCanvas width={Math.max(1, view.w - HEADER_W)} scrollLeft={view.scrollLeft} pps={pps} fps={project.settings.fps} />
              <RulerPlayhead pps={pps} />
              {(project.markIn != null || project.markOut != null) && (
                <div
                  className="io-range"
                  style={{
                    left: (project.markIn ?? 0) * pps,
                    width: Math.max(2, ((project.markOut ?? Math.max(duration, project.markIn ?? 0)) - (project.markIn ?? 0)) * pps),
                  }}
                  title={t('export.range')}
                />
              )}
              {project.markers.map((m) => (
                <div key={m.id} style={{ display: 'contents' }}>
                  <div
                    className="marker"
                    style={{ left: m.time * pps, background: m.color }}
                    title={m.label || t('marker.hint')}
                    onPointerDown={(e) => onMarkerDown(e, m.id)}
                    onDoubleClick={() => void renameMarker(m.id)}
                    onContextMenu={(e) => markerMenu(e, m.id)}
                  />
                  {m.label && (
                    <span className="marker-label" style={{ left: m.time * pps + 7, color: m.color }}>
                      {m.label}
                    </span>
                  )}
                </div>
              ))}
            </div>
          </div>

          {rows.map((track) => {
            const h = trackHeight(track);
            return (
              <div className="tl-row" key={track.id} style={{ height: h }}>
                <TrackHeader track={track} height={h} onContextMenu={(e) => laneMenu(e, track)} />
                <div
                  className={`track-lane ${track.locked ? 'locked' : ''} ${dropTarget === track.id ? 'drop-target' : ''}`}
                  data-track-id={track.id}
                  style={{ width: contentW }}
                  onPointerDown={(e) => onLanePointerDown(e, track)}
                  onContextMenu={(e) => e.target === e.currentTarget && laneMenu(e, track)}
                  {...laneDragProps(track, track.id)}
                >
                  {track.clips.map((clip) => (
                    <ClipView
                      key={clip.id}
                      clip={clip}
                      track={track}
                      pps={pps}
                      height={h}
                      selected={selSet.has(clip.id)}
                      media={clip.mediaId ? media.get(clip.mediaId) : undefined}
                      rt={clip.mediaId ? runtime[clip.mediaId] : undefined}
                      razor={tool === 'razor'}
                      waveVersion={waveVersion}
                      linked={!!clip.link && paired.has(clip.link)}
                      joinL={!!joins.get(clip.id)?.l}
                      joinR={!!joins.get(clip.id)?.r}
                      fadeTip={fadeTip?.id === clip.id ? fadeTip : null}
                      onPointerDown={onClipPointerDown}
                      onFadeDown={onFadeDown}
                      onContextMenu={clipMenu}
                      onDoubleClick={onClipDoubleClick}
                    />
                  ))}
                  {(runs.get(track.id) ?? []).map((run) => (
                    <div
                      key={run.ids[0]}
                      className={`clip-run ${run.ids.some((id) => selSet.has(id)) ? 'selected' : ''}`}
                      style={{ left: run.start * pps, width: Math.max(2, (run.end - run.start) * pps) }}
                    >
                      <div className="clip-label">
                        <Icon name={TYPE_ICON[run.clip.type]} size={12} />
                        <span>{run.clip.name}</span>
                        <span className="badge">{t('dyn.ramp')}</span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            );
          })}

          <div className="tl-row tl-add-row">
            <div className="track-header" style={{ width: HEADER_W }} />
            <div className={`track-lane ${dropTarget === '__new__' ? 'drop-target' : ''}`} style={{ width: contentW }} {...laneDragProps(null, '__new__')}>
              {t('tl.newTrack')}
            </div>
          </div>

          {project.markers.map((m) => (
            <div key={m.id} className="marker-line" style={{ left: HEADER_W + m.time * pps, background: m.color }} />
          ))}
          {snapLine !== null && <div className="snap-line" style={{ left: HEADER_W + snapLine * pps }} />}
          {marquee && <div className="marquee" style={{ left: marquee.x, top: marquee.y, width: marquee.w, height: marquee.h }} />}
          <PlayheadLine pps={pps} scrollRef={scrollRef} />
        </div>
      </div>
      {/* Over the lanes in view and not among them, so it stays in the middle while they scroll. */}
      {!hasClips && (
        <div className="tl-empty" style={{ left: HEADER_W }}>
          <Icon name="import" size={18} />
          <span>{t('tl.dropHint')}</span>
        </div>
      )}
      <TimelineHints />
    </div>
  );
}
