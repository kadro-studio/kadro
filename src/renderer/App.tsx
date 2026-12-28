import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { handleKeyDown } from './commands';
import { Dialogs } from './components/Dialogs';
import { Inspector } from './components/Inspector';
import { LeftPanel } from './components/LeftPanel';
import { Preview } from './components/Preview';
import { TopBar } from './components/TopBar';
import { Timeline } from './components/timeline/Timeline';
import { api } from './api';
import { APP_NAME } from '../shared/brand';
import { useT, useLang } from './i18n';
import { handleCloseRequest, openDialog, openProjectFile, setLeftTab, syncDirtyFlag } from './store/actions';
import { startPerfSync, usePrefs } from './store/prefs';
import { PromptHost } from './components/PromptHost';
import { TooltipHost } from './ui/Tooltip';
import { isDirty, toast, useEditor } from './store/editor';
import { importFiles, startProxyProgressListener } from './store/media';
import { pendingRecovery, startAutosave } from './store/autosave';
import { reloadMods } from './store/mods';
import { handleWorkshopLink, initWorkshop, refreshAccount } from './store/workshop';
import { initUpdates } from './store/updates';
import { UpdateBanner } from './components/UpdateBanner';
import { TourOverlay } from './components/Onboarding';
import { ContextMenuHost } from './ui/ContextMenu';
import { sideWidth, timelineHeight } from './ui/fitWindow';
import { CommandPalette } from './components/CommandPalette';
import { SafeZones } from './components/SafeZones';

interface Layout {
  left: number;
  right: number;
  timeline: number;
}

function loadLayout(): Layout {
  try {
    const raw = JSON.parse(localStorage.getItem('vr.layout') ?? '');
    if (raw && raw.left && raw.right && raw.timeline) return raw as Layout;
  } catch {
    // default layout
  }
  return defaultLayout();
}

function defaultLayout(): Layout {
  return { left: 390, right: 330, timeline: Math.round(window.innerHeight * 0.38) };
}

function Splitter({ dir, onStart, onDrag }: { dir: 'left' | 'right' | 'h'; onStart?: () => void; onDrag: (dx: number, dy: number) => void }) {
  const [dragging, setDragging] = useState(false);
  return (
    <div
      className={`${dir === 'h' ? 'split-h' : `split-v ${dir}`} ${dragging ? 'dragging' : ''}`}
      onPointerDown={(e) => {
        e.preventDefault();
        setDragging(true);
        onStart?.();
        let x = e.clientX;
        let y = e.clientY;
        const move = (ev: PointerEvent) => {
          onDrag(ev.clientX - x, ev.clientY - y);
          x = ev.clientX;
          y = ev.clientY;
        };
        const up = () => {
          setDragging(false);
          window.removeEventListener('pointermove', move);
          window.removeEventListener('pointerup', up);
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
      }}
    />
  );
}

/** The gap of .toasts in styles.css. */
const TOAST_GAP = 8;

function Toasts() {
  const toasts = useEditor((s) => s.toasts);
  const room = useRef<HTMLDivElement>(null);
  // The oldest messages that do not fit into the room are not shown until there is a place for them. `hidden` is not
  // a prop: every message has to be measured as it would be shown, and React must not put the old value back.
  const fit = () => {
    if (!room.current) return;
    const all = [...room.current.parentElement!.querySelectorAll<HTMLElement>('.toast')].reverse();
    for (const el of all) el.hidden = false;
    let free = room.current.getBoundingClientRect().height;
    let full = false;
    for (const el of all) {
      if (!full) {
        const h = el.getBoundingClientRect().height;
        full = h > free + 0.5;
        free -= h + TOAST_GAP;
      }
      el.hidden = full;
    }
  };
  useLayoutEffect(fit, [toasts]);
  // The room changes with the window, the hint strip, the update card and a dialog. Its marker is watched, not the
  // stack itself: hiding a message can make the stack narrower, and an observer must not cause what it observes. The
  // marker is as wide as the window, because the messages get narrower with it, and so taller.
  useEffect(() => {
    const ro = new ResizeObserver(fit);
    ro.observe(room.current!);
    return () => ro.disconnect();
  }, []);
  return (
    <div className="toasts">
      <div className="toasts-room" ref={room} />
      {toasts.map((x) => (
        <div key={x.id} className={`toast ${x.kind}`}>
          {x.text}
        </div>
      ))}
    </div>
  );
}

export function App() {
  const t = useT();
  const [layout, setLayout] = useState<Layout>(loadLayout);
  const mirror = usePrefs((p) => p.layoutMirror);
  // Preferences → Interface → Reset puts the panels back to their default sizes.
  useEffect(() => {
    const reset = () => setLayout(defaultLayout());
    window.addEventListener('kadro:resetLayout', reset);
    return () => window.removeEventListener('kadro:resetLayout', reset);
  }, []);
  const [fileDrag, setFileDrag] = useState(false);
  const name = useEditor((s) => s.project.name);
  const filePath = useEditor((s) => s.filePath);
  const dirty = useEditor((s) => isDirty(s));
  const lang = useLang((s) => s.lang);

  useEffect(() => {
    try {
      localStorage.setItem('vr.layout', JSON.stringify(layout));
    } catch {
      // storage unavailable
    }
  }, [layout]);

  useEffect(() => startPerfSync(api), []);

  useEffect(() => {
    window.addEventListener('keydown', handleKeyDown);
    const stop = startProxyProgressListener();
    const stopAutosave = startAutosave();
    void reloadMods();
    // Project files open; workshop files (.kadroitem, .vrmod, .cube) install.
    const openFile = (file: string) => void (/\.vrproj$/i.test(file) ? openProjectFile(file) : importFiles([file]));
    // A crash recovery comes first, then a file opened from Explorer, then (if the
    // user asked for it) the last project.
    void Promise.all([pendingRecovery(), api.takeOpenFile()]).then(([data, file]) => {
      if (data) useEditor.setState({ recovery: data });
      if (file) openFile(file);
      else if (!data && usePrefs.getState().openLastProject) {
        const last = usePrefs.getState().recent[0];
        if (last) void openProjectFile(last.path);
      }
    });
    const stopOpen = api.onOpenFile(openFile);
    const stopClose = api.onCloseRequest(() => void handleCloseRequest());
    void initWorkshop();
    const stopAuth = api.onWorkshopAuth((ok) => {
      toast(ok ? t('ws.signedIn') : t('ws.signInFailed'), ok ? 'success' : 'error');
      void refreshAccount();
    });
    const stopLinks = api.onDeepLink((url) => {
      if (handleWorkshopLink(url)) setLeftTab('workshop');
    });
    void api.takeLink();
    const onRejection = (e: PromiseRejectionEvent) => {
      console.error(e.reason);
      toast(t('toast.unexpected', { err: e.reason instanceof Error ? e.reason.message : String(e.reason) }), 'error');
    };
    window.addEventListener('unhandledrejection', onRejection);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('unhandledrejection', onRejection);
      stop();
      stopAutosave();
      stopOpen();
      stopClose();
      stopAuth();
      stopLinks();
    };
  }, [t]);

  useEffect(() => {
    const file = filePath ? filePath.split(/[\\/]/).pop() : name;
    api.setTitle(`${dirty ? '● ' : ''}${file} — ${APP_NAME}`);
    syncDirtyFlag();
  }, [name, filePath, dirty, lang]);

  useEffect(() => initUpdates(), []);

  // First run: ask how much the user has edited before (not in automated tests).
  useEffect(() => {
    void api.appInfo().then((info) => {
      const s = useEditor.getState();
      if (info.firstRun && !usePrefs.getState().onboarded && !s.recovery && !s.dialog) openDialog('welcome');
    });
  }, []);

  // Files dropped anywhere outside the timeline go to the media bin.
  useEffect(() => {
    let depth = 0;
    const isFiles = (e: DragEvent) => !!e.dataTransfer?.types.includes('Files');
    const enter = (e: DragEvent) => {
      if (!isFiles(e)) return;
      depth++;
      setFileDrag(true);
    };
    const leave = (e: DragEvent) => {
      if (!isFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) setFileDrag(false);
    };
    const over = (e: DragEvent) => {
      if (isFiles(e)) e.preventDefault();
    };
    const reset = () => {
      depth = 0;
      setFileDrag(false);
    };
    // No mouse moves happen during a drag: the first one after it means it is over
    // (dropped where the event did not reach us, or cancelled outside the window).
    const moved = () => {
      if (depth > 0) reset();
    };
    const drop = (e: DragEvent) => {
      if (!isFiles(e) || e.defaultPrevented) return;
      e.preventDefault();
      const paths = [...(e.dataTransfer?.files ?? [])].map((f) => api.getPathForFile(f)).filter(Boolean);
      if (paths.length) void importFiles(paths);
    };
    window.addEventListener('dragenter', enter);
    window.addEventListener('dragleave', leave);
    window.addEventListener('dragover', over);
    // The timeline stops the drop event, so the hint is cleared before targets see it.
    window.addEventListener('drop', reset, true);
    window.addEventListener('drop', drop);
    window.addEventListener('mousemove', moved);
    return () => {
      window.removeEventListener('dragenter', enter);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('dragover', over);
      window.removeEventListener('drop', reset, true);
      window.removeEventListener('drop', drop);
      window.removeEventListener('mousemove', moved);
    };
  }, []);

  const workspace = useRef<HTMLDivElement>(null);
  const sides = useRef({ left: layout.left, right: layout.right });
  const row = useRef(layout.timeline);
  // In a small window the side panels are drawn narrower and the timeline lower than their kept sizes (.workspace in
  // styles.css). A drag starts from the sizes in sight, and the kept ones change only when a panel really does.
  const shown = (area: string, side: 'width' | 'height', kept: number) => {
    const size = workspace.current?.querySelector(area)?.getBoundingClientRect()[side] ?? kept;
    return Math.abs(size - kept) < 0.5 ? kept : size;
  };
  const startSides = () => {
    sides.current = { left: shown('.area-left', 'width', layout.left), right: shown('.area-right', 'width', layout.right) };
  };
  const dragSide = (side: 'left' | 'right', dx: number) => {
    const now = sides.current;
    // Less the 4 px padding at each side.
    const room = workspace.current!.getBoundingClientRect().width - 8;
    const width = sideWidth(now[side] + dx, now[side === 'left' ? 'right' : 'left'], room);
    // At its limit already: at a larger interface scale the measured width differs from the counted one by a hair.
    if (Math.abs(width - now[side]) < 0.1) return;
    const next = { ...now, [side]: width };
    sides.current = next;
    setLayout((l) => ({ ...l, ...next }));
  };
  const startRow = () => {
    row.current = shown('.area-timeline', 'height', layout.timeline);
  };
  const dragRow = (dy: number) => {
    // Less the 4 px padding under the timeline.
    const height = timelineHeight(row.current - dy, workspace.current!.getBoundingClientRect().height - 4);
    // At its limit already: at a larger interface scale the measured height differs from the counted one by a hair.
    if (Math.abs(height - row.current) < 0.1) return;
    row.current = height;
    setLayout((l) => ({ ...l, timeline: height }));
  };
  return (
    <div className="app" onContextMenu={(e) => e.preventDefault()}>
      <TopBar />
      <div
        ref={workspace}
        className={mirror ? 'workspace mirrored' : 'workspace'}
        style={
          {
            // Mirrored, the media panel sits in the last column and the inspector in the first.
            '--left-w': `${mirror ? layout.right : layout.left}px`,
            '--right-w': `${mirror ? layout.left : layout.right}px`,
            '--tl-h': `${layout.timeline}px`,
          } as React.CSSProperties
        }
      >
        <div className="area-left panel">
          <LeftPanel />
        </div>
        <Splitter dir="left" onStart={startSides} onDrag={(dx) => dragSide('left', mirror ? -dx : dx)} />
        <div className="area-center panel">
          <Preview />
        </div>
        <Splitter dir="right" onStart={startSides} onDrag={(dx) => dragSide('right', mirror ? dx : -dx)} />
        <div className="area-right panel">
          <Inspector />
        </div>
        <Splitter dir="h" onStart={startRow} onDrag={(_dx, dy) => dragRow(dy)} />
        <div className="area-timeline panel">
          <Timeline />
        </div>
      </div>
      <Dialogs />
      <CommandPalette />
      <SafeZones />
      <ContextMenuHost />
      <PromptHost />
      <TooltipHost />
      {/* The card comes before the messages: they stand above it by a CSS anchor (styles.css, .update-banner), and an
          anchor is found only when it is earlier in the page than what it places. */}
      <UpdateBanner />
      <Toasts />
      <TourOverlay />
      {fileDrag && <div className="drop-overlay">{t('media.dropHint')}</div>}
    </div>
  );
}
