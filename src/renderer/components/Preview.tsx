import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { contentSize, layerBox, pointInBox } from '../core/geometry';
import { setPropAt, propValue } from '../core/keyframes';
import { findClip, mediaMap, projectDuration } from '../core/project';
import { resolveScene, type LayerPlan } from '../core/scene';
import { formatTimecode, parseTimecode } from '../core/time';
import { measureText } from '../engine/text';
import { player } from '../engine/player';
import { useT } from '../i18n';
import { shortcutLabel, withShortcut } from '../keymap';
import { commitPreview, previewEdit, select, toast, useEditor } from '../store/editor';
import { setPrefs, usePrefs } from '../store/prefs';
import { saveSnapshot, toggleLoop } from '../commands';
import { openDialog, openProjectFile } from '../store/actions';
import { MenuItems, type MenuEntry } from '../ui/ContextMenu';
import { Icon } from '../ui/Icon';
import { IconButton } from '../ui/controls';
import { LevelMeter, ScopesPanel } from './Scopes';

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
  // Files imported but none on the timeline yet: the next step, not the import hint (beginner-ux P13).
  const hasMedia = useEditor((s) => s.project.media.length > 0);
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

  const onStagePointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('.sel-box')) return;
    const s = useEditor.getState();
    const rect = stageRef.current!.getBoundingClientRect();
    const k = box.width / s.project.settings.width;
    const px = (e.clientX - rect.left - box.left) / k;
    const py = (e.clientY - rect.top - box.top) / k;
    const media = mediaMap(s.project);
    const plans = resolveScene(s.project, s.playhead, media).filter((p) => !p.tail && !p.track.locked);
    for (let i = plans.length - 1; i >= 0; i--) {
      const plan = plans[i];
      if (pointInBox(layerBox(plan, planContent(plan, media), s.project.settings.width, s.project.settings.height), px, py)) {
        select([plan.clip.id]);
        return;
      }
    }
    select([]);
  };

  return (
    <div className="preview">
      <div className="preview-body">
        <div className="preview-stage" ref={stageRef} onPointerDown={onStagePointerDown}>
          <canvas ref={canvasRef} className="preview-canvas" style={{ left: box.left, top: box.top, width: box.width, height: box.height }} />
          <TransformOverlay box={box} />
          {!hasClips && (
            <div className="preview-empty">
              <div>
                <img className="empty-logo" src="./logo.png" alt="" draggable={false} />
                <h3>{hasMedia ? t('preview.nextTitle') : t('preview.emptyTitle')}</h3>
                <div>{hasMedia ? t('preview.nextHint') : t('preview.emptyHint', { key: shortcutLabel('import') || '—' })}</div>
                <button className="btn empty-template" onClick={() => openDialog('templates')}>
                  <Icon name="layers" size={15} />
                  {t('tpl.start')}
                </button>
                <RecentProjects />
              </div>
            </div>
          )}
        </div>
        {showScopes && <ScopesPanel />}
      </div>
      <Transport stageRef={stageRef} />
    </div>
  );
}

function RecentProjects() {
  const t = useT();
  const recent = usePrefs((p) => p.recent);
  const hasMedia = useEditor((s) => s.project.media.length > 0);
  if (recent.length === 0 || hasMedia) return null;
  return (
    <div className="recent-list">
      <h4>{t('preview.recent')}</h4>
      {recent.slice(0, 5).map((r) => (
        <button key={r.path} className="recent-item" onClick={() => void openProjectFile(r.path)} title={r.path}>
          <span>{r.name}</span>
          <small>{r.path}</small>
        </button>
      ))}
    </div>
  );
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
        <div className="sel-rotate" onPointerDown={begin('rotate')} />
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
          <Icon name={playing ? 'pause' : 'play'} size={18} />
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
        <TransportMenu items={more} />
      </div>
    </div>
  );
}

/**
 * «…» at the right end of the bar, shown in place of the buttons before it when the preview panel is
 * narrow (styles.css). Used like the app's other menus. Opened with the mouse, the focus stays on «…»
 * (as with the File and Edit menus), so Space still plays and pauses, Enter closes the menu again and
 * ↓ or ↑ go into it. Opened with the keys (Enter or ↓ on «…», ↑: at the last item), an item has the
 * focus: ↑ ↓ Home End move, Enter or Space chooses one. A press of the mouse never moves the focus
 * into the menu, so an item has it only from the keys and is then highlighted; while the keys are in
 * use, the item under the pointer takes the focus. Esc, a click elsewhere or leaving the window closes
 * the menu, and Tab leaves it. It is drawn in <body>, so a narrow or short preview panel never cuts it off.
 */
function TransportMenu({ items }: { items: MenuEntry[] }) {
  const t = useT();
  // Open, and where the focus goes: the first or the last item (opened with the keys), or it stays on
  // «…» (opened with the mouse).
  const [open, setOpen] = useState<'first' | 'last' | 'button' | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const label = t('preview.more');
  const entries = () => [...(menu.current?.querySelectorAll<HTMLButtonElement>('.menu-item:not(:disabled)') ?? [])];
  /** Focuses item j, counted round (-1: the last). */
  const focusItem = (j: number) => {
    const list = entries();
    list[(j + list.length) % list.length]?.focus({ preventScroll: true });
  };
  const close = (refocus: boolean) => {
    setOpen(null);
    setPos(null);
    if (refocus) button.current?.focus({ preventScroll: true });
  };

  // Above «…» with its right edge on the button's (below it when there is no room above), inside the
  // window. Measured by its layout size (offsetWidth/Height): getBoundingClientRect would include the
  // 99 % scale its pop-in animation (styles.css) has at this moment.
  useLayoutEffect(() => {
    if (!open || !menu.current || !button.current) return;
    const b = button.current.getBoundingClientRect();
    const w = menu.current.offsetWidth;
    const h = menu.current.offsetHeight;
    const left = Math.max(8, Math.min(b.right - w, window.innerWidth - w - 8));
    const above = b.top - 6 - h;
    setPos({ left, top: above >= 8 ? above : Math.max(8, Math.min(b.bottom + 6, window.innerHeight - h - 8)) });
    if (open !== 'button') focusItem(open === 'last' ? -1 : 0);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (!menu.current?.contains(target) && !button.current?.contains(target)) close(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      close(true);
    };
    const gone = () => close(false);
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', gone);
    window.addEventListener('resize', gone);
    return () => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', gone);
      window.removeEventListener('resize', gone);
    };
  }, [open]);

  // Keys inside the menu stay there: the timeline's shortcuts (Space plays, ← → step) do not run.
  const onMenuKey = (e: React.KeyboardEvent) => {
    if (e.key === 'Tab') {
      // The focus goes back to «…», and Tab moves on from there as if the menu were not open.
      close(true);
      return;
    }
    // Only an item can have the focus here, and only from the keys (see onMouseDown below).
    const list = entries();
    const i = list.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'ArrowDown') focusItem(i + 1);
    else if (e.key === 'ArrowUp') focusItem(i < 0 ? -1 : i - 1);
    else if (e.key === 'Home') focusItem(0);
    else if (e.key === 'End') focusItem(-1);
    else if (e.key === 'Enter' || e.key === ' ') list[i]?.click();
    else if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    e.stopPropagation();
  };

  // While the keys are in use (an item has the focus), the item under the pointer takes it: the item
  // highlighted is the one Enter chooses. Opened with the mouse, the focus stays on «…».
  const onMenuPointerMove = (e: React.PointerEvent) => {
    const item = (e.target as Element).closest<HTMLButtonElement>('.menu-item');
    if (item && !item.disabled && item !== document.activeElement && menu.current?.contains(document.activeElement)) item.focus({ preventScroll: true });
  };

  return (
    <>
      <button
        ref={button}
        className={`icon-btn transport-more ${open ? 'active' : ''}`}
        title={label}
        aria-label={label}
        aria-haspopup="true"
        aria-expanded={!!open}
        // A click of the mouse leaves the focus on «…»; a click from the keys (Space, where it is not
        // the key that plays) puts it on the first item.
        onClick={(e) => (open ? close(false) : setOpen(e.detail === 0 ? 'first' : 'button'))}
        onKeyDown={(e) => {
          // Tab away from «…» closes its menu, as Tab in the menu does.
          if (e.key === 'Tab') {
            if (open) close(false);
            return;
          }
          // Not Space: on «…», as on every other button of the bar, it plays and pauses (commands.ts).
          const how = e.key === 'ArrowUp' ? 'last' : e.key === 'ArrowDown' || e.key === 'Enter' ? 'first' : null;
          if (!how) return;
          e.preventDefault();
          e.stopPropagation();
          if (!open) setOpen(how);
          // Open with the focus here (opened with the mouse): Enter closes it, as a click does; ↓ ↑ go in.
          else if (e.key === 'Enter') close(true);
          else focusItem(how === 'last' ? -1 : 0);
        }}
      >
        <Icon name="more" size={18} />
      </button>
      {open &&
        createPortal(
          <div
            ref={menu}
            className="menu-dropdown transport-menu"
            style={pos ?? { left: -9999, top: -9999 }}
            onKeyDown={onMenuKey}
            // A press of the mouse leaves the focus where it is: no item takes it unseen (a click still chooses).
            onMouseDown={(e) => e.preventDefault()}
            onPointerMove={onMenuPointerMove}
          >
            <MenuItems items={items} onDone={() => close(true)} />
          </div>,
          document.body,
        )}
    </>
  );
}
