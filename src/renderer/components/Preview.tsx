import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { contentSize, layerBox, pointInBox } from '../core/geometry';
import { setPropAt, propValue } from '../core/keyframes';
import { findClip, mediaMap, projectDuration } from '../core/project';
import { resolveScene, type LayerPlan } from '../core/scene';
import { formatTimecode, parseTimecode } from '../core/time';
import type { Clip } from '../core/types';
import { measureText } from '../engine/text';
import { player } from '../engine/player';
import { useT } from '../i18n';
import { shortcutLabel, withShortcut } from '../keymap';
import { commitPreview, previewEdit, select, toast, useEditor } from '../store/editor';
import { setPrefs, usePrefs } from '../store/prefs';
import { requestTextEdit } from '../store/textEdit';
import { saveSnapshot, toggleLoop } from '../commands';
import type { MenuEntry } from '../ui/ContextMenu';
import { placeRotateHandle } from '../ui/fitWindow';
import { Icon } from '../ui/Icon';
import { MoreMenu } from '../ui/MoreMenu';
import { IconButton } from '../ui/controls';
import { LevelMeter, ScopesPanel } from './Scopes';
import { StartPanel } from './StartPanel';

interface StageBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

export function Preview() {
  const t = useT();
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [box, setBox] = useState<StageBox>({ left: 0, top: 0, width: 0, height: 0 });
  const width = useEditor((s) => s.project.settings.width);
  const height = useEditor((s) => s.project.settings.height);
  const hasClips = useEditor((s) => s.project.tracks.some((tr) => tr.clips.length > 0));
  const showScopes = usePrefs((p) => p.showScopes);

  useEffect(() => {
    if (!canvasRef.current) return;
    try {
      player.attach(canvasRef.current);
    } catch (e) {
      console.error(e);
      toast(t('toast.webgl'), 'error');
    }
    return () => player.detach();
  }, [t]);

  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const fit = () => {
      const pad = 12;
      const sw = Math.max(1, stage.clientWidth - pad * 2);
      const sh = Math.max(1, stage.clientHeight - pad * 2);
      const aspect = width / height;
      let w = sw;
      let h = w / aspect;
      if (h > sh) {
        h = sh;
        w = h * aspect;
      }
      setBox({ left: Math.round((stage.clientWidth - w) / 2), top: Math.round((stage.clientHeight - h) / 2), width: Math.round(w), height: Math.round(h) });
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(stage);
    return () => ro.disconnect();
  }, [width, height]);

  /** The unlocked clips drawn under the pointer, the topmost first. */
  const hitsAt = (at: Point) => {
    const rect = stageRef.current!.getBoundingClientRect();
    const k = box.width / width;
    return hitClips((at.clientX - rect.left - box.left) / k, (at.clientY - rect.top - box.top) / k);
  };
  const titlePress = useTitleDoubleClick((at) => titleToEdit(hitsAt(at)));

  const onStagePointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('.sel-box')) return;
    const top = hitsAt(e)[0];
    select(top ? [top.id] : []);
  };

  return (
    <div className="preview">
      <div className="preview-body">
        <div className="preview-stage" ref={stageRef} onPointerDown={onStagePointerDown} {...titlePress}>
          <canvas ref={canvasRef} className="preview-canvas" style={{ left: box.left, top: box.top, width: box.width, height: box.height }} />
          <TransformOverlay box={box} />
          {!hasClips && (
            <div className="preview-empty">
              <StartPanel />
            </div>
          )}
        </div>
        {showScopes && <ScopesPanel />}
      </div>
      <Transport stageRef={stageRef} />
    </div>
  );
}

/** The clips of unlocked tracks drawn at a point of the frame (project pixels) at the playhead, the topmost first. */
export function hitClips(px: number, py: number): Clip[] {
  const s = useEditor.getState();
  const { width, height } = s.project.settings;
  const media = mediaMap(s.project);
  return resolveScene(s.project, s.playhead, media)
    .filter((p) => !p.tail && !p.track.locked && pointInBox(layerBox(p, planContent(p, media), width, height), px, py))
    .map((p) => p.clip)
    .reverse();
}

/**
 * The title a double-click means, of the clips under the pointer (the topmost first): the topmost one. Adjustment and
 * overlay layers cover the whole frame, so it is looked for under them; under a picture or a shape it is not.
 */
export function titleToEdit(hits: Clip[]): string | null {
  const top = hits.find((c) => c.type !== 'adjustment' && c.type !== 'overlay');
  return top?.type === 'text' ? top.id : null;
}

interface Point {
  clientX: number;
  clientY: number;
}
/** Two presses no further apart than this (ms) are a double-click. */
const DOUBLE_MS = 400;
/** A pointer that stays this close (px) to where it was pressed has not moved: a hand shakes by a pixel or two. */
const STILL_PX = 4;
const moved = (from: Point, to: Point) => Math.hypot(to.clientX - from.clientX, to.clientY - from.clientY) >= STILL_PX;

/**
 * A double-click on a title selects it and asks the inspector for its text field. It is told by its presses; the
 * browser's own double-click serves people whose double-click is set slower in Windows. The selection box, which by
 * the second press lies over the title, gets both presses, but while the pointer has not moved from a press on a
 * title it does not hear of its moves: neither press shifts the title or leaves an undo step. Once the pointer has
 * moved, the press is an ordinary drag, the second one too: people click a title and at once press again to drag it.
 * The handles of the box are left alone, except a rotation handle that had to move into the frame: it covers a part
 * of its title, or stands close by, so a double-click on it means that title.
 */
function useTitleDoubleClick(titleAt: (at: Point) => string | null) {
  const last = useRef<(Point & { title: string; time: number; answered: boolean }) | null>(null);

  /** The clip the selection box is drawn round, when it is a title. */
  const selectedTitle = () => {
    const { project, selection } = useEditor.getState();
    const clip = findClip(project, selection[0])?.clip;
    return clip?.type === 'text' ? clip.id : null;
  };

  const edit = (title: string) => {
    player.pause();
    select([title]);
    requestTextEdit(title);
  };

  const onPointerDownCapture = (e: React.PointerEvent) => {
    const before = last.current;
    last.current = null;
    // On the whole screen there is no inspector to type in.
    if (e.button !== 0 || document.fullscreenElement) return;
    const target = e.target as HTMLElement;
    const movedHandle = target.closest('.sel-rotate.moved');
    if (!movedHandle && target.closest('.sel-handle, .sel-rotate')) return;
    const title = movedHandle ? selectedTitle() : titleAt(e);
    if (!title) return;
    const press = { clientX: e.clientX, clientY: e.clientY, title, time: e.timeStamp, answered: false };
    last.current = press;
    const second = before?.title === title && press.time - before.time <= DOUBLE_MS && !moved(before, press);
    if (second) press.answered = true;
    const end = () => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', end, true);
    };
    const onMove = (ev: PointerEvent) => {
      if (moved(press, ev)) end();
      else ev.stopPropagation();
    };
    const onUp = () => {
      end();
      // After the click that is still to come, so that nothing takes the focus from the field again.
      if (second) setTimeout(() => edit(title), 0);
    };
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', end, true);
  };

  const onDoubleClick = (e: React.MouseEvent) => {
    const press = last.current;
    if (!press || press.answered || moved(press, e)) return;
    press.answered = true;
    edit(press.title);
  };

  return { onPointerDownCapture, onDoubleClick };
}

function planContent(plan: LayerPlan, media: Map<string, import('../core/types').MediaAsset>) {
  const { clip } = plan;
  const s = useEditor.getState().project.settings;
  const m = clip.mediaId ? media.get(clip.mediaId) : undefined;
  return contentSize(clip, m, s.width, s.height, clip.text ? measureText(clip.text) : undefined);
}

type DragKind = 'move' | 'scale' | 'rotate' | 'stretchX' | 'stretchY';

function TransformOverlay({ box }: { box: StageBox }) {
  const project = useEditor((s) => s.project);
  const selection = useEditor((s) => s.selection);
  const playhead = useEditor((s) => s.playhead);
  const playing = useEditor((s) => s.playing);
  const [guides, setGuides] = useState<{ v: boolean; h: boolean }>({ v: false, h: false });
  // The rotation handle's place while it is dragged: it stays where it was taken, under the pointer.
  const [held, setHeld] = useState<{ at: ReturnType<typeof placeRotateHandle> } | null>(null);

  if (playing || selection.length !== 1 || box.width === 0) return null;
  const found = findClip(project, selection[0]);
  if (!found || found.clip.type === 'audio' || found.track.locked) return null;
  const media = mediaMap(project);
  const plan = resolveScene(project, playhead, media).find((p) => p.clip.id === found.clip.id && !p.tail);
  if (!plan) return null;

  const { width: W, height: H, fps } = project.settings;
  const k = box.width / W;
  const lb = layerBox(plan, planContent(plan, media), W, H);
  const clipId = found.clip.id;
  const local = playhead - found.clip.start;
  const tol = 0.5 / fps;

  const begin = (kind: DragKind) => (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    const target = e.currentTarget as HTMLElement;
    target.setPointerCapture(e.pointerId);
    if (kind === 'rotate') setHeld({ at: turnAt });
    const clip = found.clip;
    const x0 = propValue(clip, 'x', local);
    const y0 = propValue(clip, 'y', local);
    const s0 = propValue(clip, 'scale', local);
    const r0 = propValue(clip, 'rotation', local);
    const stage = target.closest('.preview-stage')!.getBoundingClientRect();
    // Anchor (layer centre) in client coordinates.
    const ax = stage.left + box.left + (W / 2 + plan.x) * k;
    const ay = stage.top + box.top + (H / 2 + plan.y) * k;
    const startX = e.clientX;
    const startY = e.clientY;
    const d0 = Math.max(4, Math.hypot(startX - ax, startY - ay));
    const a0 = Math.atan2(startY - ay, startX - ax);
    // Side handles stretch along the layer's own axes, so rotation is taken out.
    const rad = (plan.rotation * Math.PI) / 180;
    const along = (cx: number, cy: number, axis: 'x' | 'y') => {
      const dx = cx - ax;
      const dy = cy - ay;
      return Math.abs(axis === 'x' ? dx * Math.cos(rad) + dy * Math.sin(rad) : -dx * Math.sin(rad) + dy * Math.cos(rad));
    };
    const sx0 = clip.transform.stretchX;
    const sy0 = clip.transform.stretchY;

    const onMove = (ev: PointerEvent) => {
      previewEdit((d) => {
        const c = d.tracks.flatMap((tr) => tr.clips).find((x) => x.id === clipId);
        if (!c) return;
        if (kind === 'move') {
          let nx = x0 + (ev.clientX - startX) / k;
          let ny = y0 + (ev.clientY - startY) / k;
          const snap = 8 / k;
          const v = !ev.altKey && Math.abs(nx) < snap;
          const h = !ev.altKey && Math.abs(ny) < snap;
          if (v) nx = 0;
          if (h) ny = 0;
          setGuides({ v, h });
          setPropAt(c, 'x', local, Math.round(nx), tol);
          setPropAt(c, 'y', local, Math.round(ny), tol);
        } else if (kind === 'stretchX' || kind === 'stretchY') {
          const axis = kind === 'stretchX' ? 'x' : 'y';
          const ratio = along(ev.clientX, ev.clientY, axis) / Math.max(4, along(startX, startY, axis));
          const v = Math.min(20, Math.max(0.05, Math.round((axis === 'x' ? sx0 : sy0) * ratio * 1000) / 1000));
          if (axis === 'x') c.transform.stretchX = v;
          else c.transform.stretchY = v;
        } else if (kind === 'scale') {
          const dist = Math.hypot(ev.clientX - ax, ev.clientY - ay);
          setPropAt(c, 'scale', local, Math.max(0.01, Math.round(s0 * (dist / d0) * 1000) / 1000), tol);
        } else {
          let deg = r0 + ((Math.atan2(ev.clientY - ay, ev.clientX - ax) - a0) * 180) / Math.PI;
          if (ev.shiftKey) deg = Math.round(deg / 15) * 15;
          setPropAt(c, 'rotation', local, Math.round(deg * 10) / 10, tol);
        }
      });
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      setGuides({ v: false, h: false });
      setHeld(null);
      commitPreview();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const w = lb.w * k;
  const h = lb.h * k;
  const stretchable = found.clip.type === 'video' || found.clip.type === 'image';
  const x = box.left + lb.cx * k - w / 2;
  const y = box.top + lb.cy * k - h / 2;
  // The picture is centred in its area, so the area is its size and twice its offset.
  const area = { width: box.width + 2 * box.left, height: box.height + 2 * box.top };
  const pivot = { x: box.left + (W / 2 + plan.x) * k, y: box.top + (H / 2 + plan.y) * k };
  const turnAt = held ? held.at : placeRotateHandle({ cx: x + w / 2, cy: y + h / 2, width: w, height: h, rotation: lb.rotation, pivot }, area);
  return (
    <>
      {guides.v && <div className="guide v" style={{ left: box.left + box.width / 2, top: box.top, height: box.height, bottom: 'auto' }} />}
      {guides.h && <div className="guide h" style={{ top: box.top + box.height / 2, left: box.left, width: box.width, right: 'auto' }} />}
      <div
        className="sel-box"
        style={{ width: w, height: h, transform: `translate(${x}px, ${y}px) rotate(${lb.rotation}deg)` }}
        onPointerDown={begin('move')}
      >
        {(['nw', 'ne', 'sw', 'se'] as const).map((c) => (
          <div key={c} className={`sel-handle ${c}`} onPointerDown={begin('scale')} />
        ))}
        {stretchable &&
          (['n', 's', 'w', 'e'] as const).map((c) => (
            <div key={c} className={`sel-handle side ${c}`} onPointerDown={begin(c === 'w' || c === 'e' ? 'stretchX' : 'stretchY')} />
          ))}
        {/* Moved (null: at its usual place over the box): the 1 px border and the handle's radius are taken off. */}
        <div
          className={turnAt ? 'sel-rotate moved' : 'sel-rotate'}
          style={turnAt ? { left: turnAt.x - 1, top: turnAt.y - 6 } : undefined}
          onPointerDown={begin('rotate')}
        />
      </div>
    </>
  );
}

function TimecodeInput() {
  const playhead = useEditor((s) => s.playhead);
  const fps = useEditor((s) => s.project.settings.fps);
  const [editing, setEditing] = useState<string | null>(null);
  if (editing !== null) {
    return (
      <input
        className="num-input timecode"
        style={{ width: 110, textAlign: 'center' }}
        autoFocus
        value={editing}
        onChange={(e) => setEditing(e.target.value)}
        onBlur={() => setEditing(null)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            const v = parseTimecode(editing, fps);
            if (v !== null) player.seek(v);
            setEditing(null);
          } else if (e.key === 'Escape') setEditing(null);
        }}
      />
    );
  }
  return (
    <span className="timecode" style={{ cursor: 'text' }} onDoubleClick={() => setEditing(formatTimecode(playhead, fps))}>
      {formatTimecode(playhead, fps)}
    </span>
  );
}

function Transport({ stageRef }: { stageRef: React.RefObject<HTMLDivElement | null> }) {
  const t = useT();
  const playing = useEditor((s) => s.playing);
  const fps = useEditor((s) => s.project.settings.fps);
  const duration = useEditor((s) => projectDuration(s.project));
  const previewScale = useEditor((s) => s.previewScale);
  const useProxies = usePrefs((p) => p.useProxies);
  const showScopes = usePrefs((p) => p.showScopes);
  const simple = usePrefs((p) => p.simpleMode);
  const loop = usePrefs((p) => p.loopPlayback);
  usePrefs((p) => p.keymap);
  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void stageRef.current?.requestFullscreen();
  };
  // The four buttons at the right end, as menu items: on a narrow preview panel (below 680 px) the bar
  // shows «…» instead of them; below 760 px it hides the duration and the level meter (styles.css, the
  // container queries under .transport). Wider, the bar is as it always was and «…» is not shown.
  const more: MenuEntry[] = [
    { label: t('preview.useProxies'), checked: useProxies, onClick: () => setPrefs({ useProxies: !usePrefs.getState().useProxies }) },
    ...(simple
      ? []
      : [{ label: t('preview.scopes'), shortcut: shortcutLabel('toggleScopes') || undefined, checked: showScopes, onClick: () => setPrefs({ showScopes: !usePrefs.getState().showScopes }) }]),
    { label: t('menu.snapshot'), shortcut: shortcutLabel('snapshot') || undefined, onClick: () => void saveSnapshot() },
    { label: t('preview.fullscreen'), onClick: toggleFullscreen },
  ];

  return (
    <div className="transport">
      <div className="transport-left">
        <TimecodeInput />
        <span className="timecode dim transport-duration">/ {formatTimecode(duration, fps)}</span>
        <LevelMeter />
      </div>
      <div className="transport-center">
        <IconButton icon="toStart" title={withShortcut(t('preview.toStart'), 'goStart')} onClick={() => player.seek(0)} />
        <IconButton icon="stepBack" title={withShortcut(t('preview.prevFrame'), 'frameBack')} onClick={() => player.stepFrames(-1)} />
        <button className="play-btn" title={withShortcut(playing ? t('preview.pause') : t('preview.play'), 'playPause')} onClick={() => player.toggle()}>
          <Icon name={playing ? 'pause' : 'play'} size={14} />
        </button>
        <IconButton icon="stepFwd" title={withShortcut(t('preview.nextFrame'), 'frameForward')} onClick={() => player.stepFrames(1)} />
        <IconButton icon="toEnd" title={withShortcut(t('preview.toEnd'), 'goEnd')} onClick={() => player.seek(duration)} />
        <IconButton icon="loop" title={withShortcut(t('cmd.loop'), 'loop')} active={loop} onClick={toggleLoop} />
      </div>
      <div className="transport-right">
        <select
          className="select compact"
          title={t('preview.quality')}
          value={previewScale}
          onChange={(e) => useEditor.setState({ previewScale: Number(e.target.value) })}
        >
          <option value={1}>{t('preview.full')}</option>
          <option value={0.5}>{t('preview.half')}</option>
          <option value={0.25}>{t('preview.quarter')}</option>
        </select>
        <IconButton icon="speed" className="transport-extra" title={t('preview.useProxies')} active={useProxies} onClick={() => setPrefs({ useProxies: !useProxies })} />
        {!simple && (
          <IconButton
            icon="scopes"
            className="transport-extra"
            title={withShortcut(t('preview.scopes'), 'toggleScopes')}
            active={showScopes}
            onClick={() => setPrefs({ showScopes: !showScopes })}
          />
        )}
        <IconButton icon="camera" className="transport-extra" title={withShortcut(t('menu.snapshot'), 'snapshot')} onClick={() => void saveSnapshot()} />
        <IconButton icon="fullscreen" className="transport-extra" title={t('preview.fullscreen')} onClick={toggleFullscreen} />
        <MoreMenu items={more} label={t('preview.more')} className="icon-btn transport-more" menuClassName="transport-menu" />
      </div>
    </div>
  );
}
