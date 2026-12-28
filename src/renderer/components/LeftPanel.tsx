import { MediaTip } from './Hints';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { fxOfKind, useFx } from '../engine/fx/registry';
import { drawFxFrame, filterThumbnail, fxThumbnail, lookThumbnail, THUMB_SIZE } from '../engine/fx/thumbs';
import { sampleUrl } from '../engine/samples';
import { fxDescription, fxName, type FxDef } from '../engine/fx/types';
import { ModsPanel } from './ModsPanel';
import { WorkshopPanel } from './WorkshopPanel';
import { LibraryPanel } from './LibraryPanel';
import { mediaUrl } from '../../shared/api';
import { FILTERS, TRANSITIONS } from '../core/effects';
import { clipEnd, emptySlot } from '../core/project';
import { TEXT_PRESETS } from '../core/textPresets';
import { formatNumber, formatBytes, formatDuration } from '../core/time';
import type { MediaAsset, Project } from '../core/types';
import { t, useLang, useT, type I18nKey } from '../i18n';
import { api } from '../api';
import {
  addAdjustmentClip,
  addColorClip,
  addEffect,
  addMediaClip,
  addShapeClip,
  addOverlayClip,
  addSticker,
  addTextClip,
  addTextFromPreset,
  applyFilter,
  applyLookPreset,
  applyLutToClips,
  applyTransitionTo,
  openDialog,
  setLeftTab,
} from '../store/actions';
import type { ShapeKind } from '../core/types';
import { toast, useEditor, type LeftTab } from '../store/editor';
import { createEditingProxy, importFiles, importViaDialog, relinkMedia, removeEditingProxy, removeMedia } from '../store/media';
import { failReasonTitle } from '../store/readFail';
import { openContextMenu, type MenuEntry } from '../ui/ContextMenu';
import { Icon, type IconName } from '../ui/Icon';
import { MoreMenu } from '../ui/MoreMenu';
import { SIMPLE_MORE_TABS } from '../ui/simple';
import { DND } from './dnd';
import { deletePreset, renamePreset, usePresets, type Look, type PresetKind } from '../store/presets';
import { addLutsViaDialog, removeLutFromLibrary, useLuts } from '../store/luts';
import { fillSlotViaDialog } from '../store/templates';
import { setPrefs, usePrefs } from '../store/prefs';
import type { LutFile } from '../../shared/api';

const TABS: { id: LeftTab; icon: IconName; label: I18nKey }[] = [
  { id: 'media', icon: 'folder', label: 'tab.media' },
  { id: 'library', icon: 'globe', label: 'tab.library' },
  { id: 'text', icon: 'text', label: 'tab.text' },
  { id: 'transitions', icon: 'transition', label: 'tab.transitions' },
  { id: 'effects', icon: 'wand', label: 'tab.effects' },
  { id: 'filters', icon: 'palette', label: 'tab.filters' },
  { id: 'elements', icon: 'shapes', label: 'tab.elements' },
  { id: 'mods', icon: 'layers', label: 'tab.mods' },
  { id: 'workshop', icon: 'workshop', label: 'tab.workshop' },
];

export function LeftPanel() {
  const t = useT();
  const tab = useEditor((s) => s.leftTab);
  const hidden = usePrefs((p) => p.hiddenTabs);
  const simple = usePrefs((p) => p.simpleMode);
  const inMore = (id: LeftTab) => simple && SIMPLE_MORE_TABS.includes(id);
  // Media always stays; the rest can be hidden from the rail's context menu.
  const tabs = TABS.filter((x) => (x.id === 'media' || !hidden.includes(x.id)) && !inMore(x.id));
  // In Simple mode the tabs a beginner rarely needs stand in a menu at the rail's bottom. A tab the user hid is not
  // there either, except while it is open (from a link or the templates window): the rail then shows where one is.
  const more = TABS.filter((x) => inMore(x.id) && (!hidden.includes(x.id) || x.id === tab));
  // Looked for among all tabs: a hidden one can be open too, and the title has to name it.
  const current = TABS.find((x) => x.id === tab) ?? TABS[0];
  const railMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    // React also passes on a right-click in the menu of "More", which is drawn outside the rail.
    if (!e.currentTarget.contains(e.target as Node)) return;
    openContextMenu(e.clientX, e.clientY, [
      ...TABS.filter((x) => x.id !== 'media').map((x) => ({
        label: t(x.label),
        checked: !hidden.includes(x.id),
        onClick: () => {
          const next = hidden.includes(x.id) ? hidden.filter((h) => h !== x.id) : [...hidden, x.id];
          setPrefs({ hiddenTabs: next });
          if (next.includes(tab)) setLeftTab('media');
        },
      })),
      { separator: true },
      { label: t('tb.showAll'), onClick: () => setPrefs({ hiddenTabs: [] }) },
    ]);
  };
  return (
    <div className="left-layout">
      <nav className="rail" onContextMenu={railMenu}>
        {/* No tooltip here and on "More": it would repeat the name under the icon and cover the next tab. */}
        {tabs.map((x) => (
          <button key={x.id} className={`rail-btn ${tab === x.id ? 'active' : ''}`} onClick={() => setLeftTab(x.id)}>
            <Icon name={x.icon} size={16} />
            <span className="rail-label">{t(x.label)}</span>
          </button>
        ))}
        {more.length > 0 && (
          <MoreMenu
            items={more.map((x) => ({ label: t(x.label), checked: x.id === tab, onClick: () => setLeftTab(x.id) }))}
            label={t('simple.more')}
            title=""
            className={`rail-btn rail-more ${inMore(tab) ? 'active here' : ''}`}
            menuClassName="more-menu rail-menu"
            place="right"
          >
            <Icon name="more" size={16} />
            <span className="rail-label">{t('simple.more')}</span>
          </MoreMenu>
        )}
      </nav>
      <div className="left-content">
        <div className="panel-title">{t(current.label)}</div>
        <div className="panel-body">
          {tab === 'media' && <MediaPanel />}
          {tab === 'library' && <LibraryPanel />}
          {tab === 'text' && <TextPanel />}
          {tab === 'transitions' && <TransitionsPanel />}
          {tab === 'effects' && <EffectsPanel />}
          {tab === 'filters' && <FiltersPanel />}
          {tab === 'elements' && <ElementsPanel />}
          {tab === 'mods' && <ModsPanel />}
          {tab === 'workshop' && <WorkshopPanel />}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------

function MediaPanel() {
  const t = useT();
  const media = useEditor((s) => s.project.media);
  const tracks = useEditor((s) => s.project.tracks);
  const used = useMemo(() => new Set(tracks.flatMap((tr) => tr.clips.map((c) => c.mediaId))), [tracks]);
  const emptySlots = media.filter(emptySlot).length;

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    const paths = [...e.dataTransfer.files].map((f) => api.getPathForFile(f)).filter(Boolean);
    if (paths.length) void importFiles(paths);
  };

  return (
    <div
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault();
          e.dataTransfer.dropEffect = 'copy';
        }
      }}
      onDrop={onDrop}
      className="media-panel"
    >
      <div className="panel-toolbar">
        <button className={media.length ? 'btn small' : 'btn small primary'} onClick={() => void importViaDialog()}>
          <Icon name="import" size={16} />
          {t('media.import')}
        </button>
        <button className="btn small" onClick={() => openDialog('autoMontage')} title={t('mt.tip')}>
          <Icon name="wand" size={16} />
          {t('mt.short')}
        </button>
        <button className="btn small" onClick={() => openDialog('link')} title={t('link.title')}>
          <Icon name="globe" size={16} />
          {t('media.fromLink')}
        </button>
      </div>
      {emptySlots > 0 && (
        <div className="tpl-banner">
          <Icon name="layers" size={16} />
          <span>{t('tpl.banner', { n: emptySlots })}</span>
          <button className="btn small primary" onClick={() => openDialog('fillTemplate')}>
            {t('tpl.fill')}
          </button>
        </div>
      )}
      {media.length === 0 ? (
        <div className="dropzone">
          <Icon name="film" size={32} />
          <strong>{t('media.emptyTitle')}</strong>
          <span>{t('media.dropHint')}</span>
        </div>
      ) : (
        <div className="media-grid">
          {media.map((m) => (
            <MediaCard key={m.id} m={m} used={used.has(m.id)} />
          ))}
        </div>
      )}
      {media.length > 0 && <MediaTip />}
    </div>
  );
}

function MediaCard({ m, used }: { m: MediaAsset; used: boolean }) {
  if (emptySlot(m)) return <SlotCard m={m} />;
  return <FileCard m={m} used={used} />;
}

/** A template slot waiting for a file: shown with its number, filled on click. */
function SlotCard({ m }: { m: MediaAsset }) {
  const t = useT();
  return (
    <div className="media-card slot" onDoubleClick={() => void fillSlotViaDialog(m.id)} title={t('tpl.slotHint')}>
      <div className="media-thumb slot">
        <span>{m.slot!.index}</span>
      </div>
      <div className="media-badge">
        <Icon name={m.kind === 'audio' ? 'music' : 'film'} size={11} />
        {formatDuration(m.duration)}
      </div>
      <div className="media-info">
        <div className="media-name">{m.name}</div>
        <div className="media-meta">
          <button className="link-btn" onClick={() => void fillSlotViaDialog(m.id)}>
            {t('tpl.pick')}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Where the pictures on the timeline end: the end of the last video or photo, and its track (the lowest one when several
 * end on the same frame; none when it is locked). Titles, shapes, colours and sound do not count. A clip that came another
 * way (dragged in, trimmed, from an older project) may end inside a frame; its end is rounded up to a whole one: a clip
 * placed a moment earlier would overlap it and go to another track. Exported for checks.
 */
export function picturesEnd(p: Project): { time: number; trackId?: string } {
  const { fps } = p.settings;
  let frame = 0;
  let trackId: string | undefined;
  for (const track of p.tracks) {
    if (track.kind !== 'video') continue;
    for (const c of track.clips) {
      if (c.type !== 'video' && c.type !== 'image') continue;
      const end = Math.ceil(clipEnd(c) * fps - 1e-6);
      if (end <= frame) continue;
      frame = end;
      trackId = track.locked ? undefined : track.id;
    }
  }
  return { time: frame / fps, trackId };
}

/**
 * A file added from its card: by a double-click, the + button or the menu. In Simple mode videos and photos line up one
 * after another, each a whole number of frames long so that no empty part of a frame stays between them (a transition needs
 * the clips to touch), and the timeline is asked to show the new clip, which may start out of sight. Otherwise, and for
 * music, the clip keeps the file's length and starts at the playhead.
 */
function addFromBin(m: MediaAsset): void {
  if (!usePrefs.getState().simpleMode) {
    addMediaClip(m.id);
    return;
  }
  const before = useEditor.getState().selection;
  addMediaClip(m.id, m.kind === 'audio' ? {} : { ...picturesEnd(useEditor.getState().project), wholeFrames: true });
  // The new clip is the selected one; its sound, when it has a clip of its own, comes after it.
  const { selection } = useEditor.getState();
  if (selection !== before && selection[0]) window.dispatchEvent(new CustomEvent('kadro:revealClip', { detail: selection[0] }));
}

function FileCard({ m, used }: { m: MediaAsset; used: boolean }) {
  const lang = useLang((s) => s.lang);
  const t = useT();
  const rt = useEditor((s) => s.runtime[m.id]);
  const icon: IconName = m.kind === 'audio' ? 'music' : m.kind === 'image' ? 'image' : 'film';
  const thumbStyle: CSSProperties = rt?.thumb ? { backgroundImage: `url("${mediaUrl(rt.thumb)}")` } : {};
  const status = rt?.status ?? 'pending';
  // A message lies over the whole picture then: the card's own icon and badge would show through behind its words.
  const unusable = status === 'missing' || status === 'error';

  const menu = (e: React.MouseEvent) => {
    e.preventDefault();
    const proxyItems: MenuEntry[] = [];
    if (m.kind === 'video' && status === 'ready' && !rt?.proxyRequired) {
      proxyItems.push(
        rt?.proxyPath
          ? { label: t('media.dropProxy'), onClick: () => removeEditingProxy(m.id) }
          : { label: t('media.makeProxy'), onClick: () => void createEditingProxy(m.id), disabled: rt?.optimizing },
      );
    }
    openContextMenu(e.clientX, e.clientY, [
      { label: t('media.add'), onClick: () => addFromBin(m), disabled: status === 'missing' },
      ...proxyItems,
      { label: t('media.relink'), onClick: () => void relinkMedia(m.id) },
      { separator: true },
      { label: t('media.remove'), onClick: () => removeMedia(m.id) },
    ]);
  };

  return (
    <div
      className={`media-card ${used ? 'used' : ''}`}
      draggable={status !== 'missing'}
      onDragStart={(e) => {
        e.dataTransfer.setData(DND.media, m.id);
        e.dataTransfer.effectAllowed = 'copy';
      }}
      onDoubleClick={() => status !== 'missing' && addFromBin(m)}
      onContextMenu={menu}
      title={`${m.name}\n${m.width ? `${m.width}×${m.height} · ` : ''}${formatBytes(m.size, t)}\n${m.original || m.path}`}
    >
      <div className={`media-thumb ${m.kind === 'audio' ? 'audio' : ''}`} style={thumbStyle}>
        {!rt?.thumb && !unusable && <Icon name={icon} size={m.kind === 'audio' ? 20 : 28} />}
      </div>
      {!unusable && (
        <div className="media-badge">
          <Icon name={icon} size={11} />
          {m.kind !== 'image' && formatDuration(m.duration)}
          {rt?.proxyPath && !rt.proxyRequired && <span title={t('media.proxyBadge')}>· P</span>}
        </div>
      )}
      {rt?.optimizing && (
        <div className="media-optimizing" title={rt.queued ? t('media.queued') : t('media.optimizing', { p: Math.round(rt.progress * 100) })}>
          <div style={{ width: `${rt.progress * 100}%` }} />
        </div>
      )}
      {status !== 'missing' && (
        <button
          className="media-add"
          title={t('media.add')}
          onClick={(e) => {
            e.stopPropagation();
            // A double-click is one wish: its second click adds nothing (keys give a count of 0) ...
            if (e.detail > 1) return;
            addFromBin(m);
          }}
          // ... and the card, which a double-click adds too, does not hear of it.
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <Icon name="plus" size={14} />
        </button>
      )}
      <div className="media-info">
        <div className="media-name">{m.name}</div>
        <div className="media-meta">
          <span>{[
            m.kind === 'audio' ? t('media.audio') : m.width ? `${m.width}×${m.height}` : '',
            m.kind === 'video' ? t('common.fps', { fps: formatNumber(m.fps, lang) }) : '',
          ].filter(Boolean).join(' · ')}</span>
        </div>
      </div>
      {status === 'proxying' && (
        <div className="media-status">
          <div style={{ width: '80%' }}>
            {rt?.queued ? t('media.queued') : t('media.proxying', { p: Math.round((rt?.progress ?? 0) * 100) })}
            <div className="progress" style={{ marginTop: 4 }}>
              <div style={{ width: `${(rt?.progress ?? 0) * 100}%` }} />
            </div>
          </div>
        </div>
      )}
      {status === 'missing' && (
        <div className="media-status error">
          <div>
            <Icon name="alert" size={16} />
            <div>{t('media.missing')}</div>
            <button className="btn small" style={{ marginTop: 4 }} onClick={() => void relinkMedia(m.id)}>
              {t('media.relink')}
            </button>
          </div>
        </div>
      )}
      {status === 'error' && (
        <div className="media-status error" title={rt?.error ? failReasonTitle(rt.error) : ''}>
          <div>
            <Icon name="alert" size={16} />
            <div>{t('media.error')}</div>
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------

/**
 * What a click on a card does. A double-click is one wish: its second click adds nothing (keys give a count of 0), as on
 * the + of a media card.
 */
const once = (add: () => void) => (e: React.MouseEvent) => {
  if (e.detail <= 1) add();
};

function textPreviewStyle(style: (typeof TEXT_PRESETS)[number]['style']): CSSProperties {
  const scale = 0.16;
  return {
    fontFamily: `"${style.fontFamily ?? 'Montserrat Variable'}", sans-serif`,
    fontSize: Math.max(10, (style.fontSize ?? 96) * scale),
    fontWeight: style.weight ?? (style.bold === false ? 400 : 700),
    fontStyle: style.italic ? 'italic' : 'normal',
    textTransform: style.uppercase ? 'uppercase' : undefined,
    color: style.color ?? '#fff',
    ...(style.gradient
      ? {
          backgroundImage: `linear-gradient(${style.gradientAngle ?? 90}deg, ${style.color}, ${style.gradientColor})`,
          WebkitBackgroundClip: 'text',
          color: 'transparent',
        }
      : {}),
    letterSpacing: (style.letterSpacing ?? 0) * scale,
    WebkitTextStroke: style.strokeWidth ? `${Math.max(0.6, style.strokeWidth * scale)}px ${style.strokeColor}` : undefined,
    textShadow: style.shadowBlur ? `0 0 ${style.shadowBlur * scale * 1.5}px ${style.shadowColor}` : undefined,
    background: style.backgroundOpacity ? `${style.background}${Math.round((style.backgroundOpacity / 100) * 255).toString(16).padStart(2, '0')}` : undefined,
    padding: style.backgroundOpacity ? '2px 6px' : undefined,
    borderRadius: style.backgroundOpacity ? 3 : undefined,
    whiteSpace: 'pre',
    textAlign: style.align ?? 'center',
    lineHeight: 1.15,
  };
}

/** The room between a sample and the edges of its card, both sides together. */
const SAMPLE_EDGES = 8;

/**
 * The sample on a text card. One wider than the card (large letters, a long word) is drawn smaller, so that it is read
 * whole; measured again when its font arrives and when the panel gets another width.
 */
function TextSample({ style, children }: { style: CSSProperties; children: ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    const card = el?.parentElement;
    if (!el || !card) return;
    // offsetWidth is the width before the scaling, so the result does not feed back into it.
    const fit = () => {
      const k = (card.clientWidth - SAMPLE_EDGES) / el.offsetWidth;
      el.style.scale = k > 0 && k < 1 ? String(k) : '';
    };
    const watch = new ResizeObserver(fit);
    watch.observe(el);
    watch.observe(card);
    fit();
    return () => watch.disconnect();
  }, []);
  return (
    <span ref={ref} style={style}>
      {children}
    </span>
  );
}

/** Right-click menu of a user preset card. */
function presetMenu(e: React.MouseEvent, kind: PresetKind, id: string): void {
  e.preventDefault();
  openContextMenu(e.clientX, e.clientY, [
    { label: `${t('presets.rename')}…`, onClick: () => void renamePreset(kind, id) },
    { label: t('common.delete'), onClick: () => void deletePreset(kind, id) },
  ]);
}

function MyTextStyles() {
  const t = useT();
  const presets = usePresets((s) => s.text);
  if (presets.length === 0) return null;
  return (
    <>
      <div className="mods-section-title">{t('presets.myStyles')}</div>
      <div className="preset-grid">
        {presets.map((p) => {
          const k = 1080 / p.ref;
          return (
            <button
              key={p.id}
              className="preset-card"
              draggable
              onDragStart={(e) => e.dataTransfer.setData(DND.text, `my:${p.id}`)}
              onClick={once(() => addTextFromPreset(p.id))}
              onContextMenu={(e) => presetMenu(e, 'text', p.id)}
              title={t('presets.styleCardHint')}
            >
              <div className="preset-visual photo-dim text-visual" style={{ backgroundImage: `url(${sampleUrl('spa')})` }}>
                <TextSample style={textPreviewStyle({ ...p.style, content: p.style.content, fontSize: p.style.fontSize * k, strokeWidth: p.style.strokeWidth * k, shadowBlur: p.style.shadowBlur * k, letterSpacing: p.style.letterSpacing * k })}>
                  {p.style.content.split('\n')[0].slice(0, 24) || p.name}
                </TextSample>
              </div>
              <div className="preset-label">{p.name}</div>
            </button>
          );
        })}
      </div>
      <div className="mods-section-title">{t('presets.builtIn')}</div>
    </>
  );
}

function TextPanel() {
  const t = useT();
  return (
    <>
      <p className="panel-hint">{t('text.hint')}</p>
      <MyTextStyles />
      <div className="preset-grid">
        {TEXT_PRESETS.map((p) => (
          <button
            key={p.id}
            className="preset-card"
            draggable
            onDragStart={(e) => e.dataTransfer.setData(DND.text, p.id)}
            onClick={once(() => addTextClip(p.id))}
          >
            <div className="preset-visual photo-dim text-visual" style={{ backgroundImage: `url(${sampleUrl('spa')})` }}>
              <TextSample style={textPreviewStyle(p.style)}>{t(p.sampleKey)}</TextSample>
            </div>
            <div className="preset-label">{t(p.nameKey)}</div>
          </button>
        ))}
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------

function transitionBStyle(type: string): CSSProperties {
  switch (type) {
    case 'dissolve':
      return { opacity: 0.5 };
    case 'fadeBlack':
      return { background: '#000' };
    case 'fadeWhite':
      return { background: '#fff' };
    case 'wipeRight':
      return { clipPath: 'inset(0 50% 0 0)' };
    case 'wipeLeft':
      return { clipPath: 'inset(0 0 0 50%)' };
    case 'wipeDown':
      return { clipPath: 'inset(0 0 50% 0)' };
    case 'wipeUp':
      return { clipPath: 'inset(50% 0 0 0)' };
    case 'wipeDiagonal':
      return { clipPath: 'polygon(0 0, 100% 0, 0 100%)' };
    case 'slideLeft':
    case 'pushLeft':
      return { transform: 'translateX(50%)' };
    case 'slideRight':
    case 'pushRight':
      return { transform: 'translateX(-50%)' };
    case 'slideUp':
    case 'pushUp':
      return { transform: 'translateY(50%)' };
    case 'slideDown':
    case 'pushDown':
      return { transform: 'translateY(-50%)' };
    case 'zoomIn':
      return { transform: 'scale(0.6)', opacity: 0.7 };
    case 'zoomOut':
      return { transform: 'scale(1.3)', opacity: 0.6 };
    case 'iris':
      return { clipPath: 'circle(32% at 50% 50%)' };
    case 'clock':
      return { clipPath: 'polygon(50% 50%, 50% 0, 100% 0, 100% 100%, 50% 100%)' };
    case 'blur':
      return { filter: 'blur(2px)', opacity: 0.6 };
    case 'spin':
      return { transform: 'rotate(-40deg) scale(0.6)' };
    default:
      return { display: 'none' };
  }
}

function transitionAStyle(type: string): CSSProperties {
  if (type === 'pushLeft') return { transform: 'translateX(-50%)' };
  if (type === 'pushRight') return { transform: 'translateX(50%)' };
  if (type === 'pushUp') return { transform: 'translateY(-50%)' };
  if (type === 'pushDown') return { transform: 'translateY(50%)' };
  if (type === 'zoomIn') return { transform: 'scale(1.3)' };
  return {};
}

/** Card for a shader effect or transition, previewed with the real shader; plays on hover. */
export function FxCard({ def, active, onClick }: { def: FxDef; active?: boolean; onClick: () => void }) {
  const lang = useLang((s) => s.lang);
  const error = useFx((s) => s.errors[def.id]);
  const [thumb, setThumb] = useState<string | null>(null);
  const [hover, setHover] = useState(false);
  const live = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    let alive = true;
    void fxThumbnail(def).then((url) => alive && setThumb(url));
    return () => {
      alive = false;
    };
  }, [def]);
  useEffect(() => {
    const ctx = live.current?.getContext('2d');
    if (!hover || !ctx || !thumb) return;
    let raf = 0;
    const t0 = performance.now();
    const tick = () => {
      const s = (performance.now() - t0) / 1000;
      // Transitions loop through their progress, effects run in real time.
      if (drawFxFrame(def, def.kind === 'transition' ? Math.min(1, (s % 1.8) / 1.4) : s + 1, ctx)) raf = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(raf);
  }, [hover, def, thumb]);
  return (
    <button
      className={`preset-card ${active ? 'active' : ''}`}
      onPointerEnter={() => setHover(true)}
      onPointerLeave={() => setHover(false)}
      draggable
      onDragStart={(e) =>
        def.kind === 'generator'
          ? e.dataTransfer.setData(DND.element, JSON.stringify({ kind: 'overlay', id: def.id }))
          : e.dataTransfer.setData(def.kind === 'effect' ? DND.effect : DND.transition, def.id)
      }
      onClick={once(onClick)}
      title={[fxDescription(def, lang), def.author && `© ${def.author}`, error].filter(Boolean).join('\n')}
    >
      <div className="preset-visual">
        {thumb ? <img src={thumb} alt="" className="fx-thumb" /> : <Icon name="wand" size={24} />}
        {hover && thumb && <canvas ref={live} className="fx-thumb fx-live" width={THUMB_SIZE.w} height={THUMB_SIZE.h} />}
        {def.source !== 'builtin' && <span className="fx-badge">MOD</span>}
        {error && <span className="fx-badge error">!</span>}
      </div>
      <div className="preset-label">{fxName(def, lang)}</div>
    </button>
  );
}

function EffectsPanel() {
  const t = useT();
  const selection = useEditor((s) => s.selection);
  const defs = useFx((s) => s.defs);
  return (
    <>
      <p className="panel-hint">{t('effects.hint')}</p>
      <div className="preset-grid">
        {fxOfKind(defs, 'effect').map((def) => (
          <FxCard key={def.id} def={def} onClick={() => addEffect(selection, def.id)} />
        ))}
      </div>
    </>
  );
}

function TransitionsPanel() {
  const t = useT();
  const selection = useEditor((s) => s.selection);
  const defs = useFx((s) => s.defs);
  const selectedType = useEditor((s) => {
    const id = s.selection[0];
    for (const tr of s.project.tracks) for (const c of tr.clips) if (c.id === id) return c.transition.type;
    return null;
  });
  const apply = (type: string) => {
    if (selection.length === 0) toast(t('toast.selectClipFirst'));
    applyTransitionTo(selection, type);
  };
  return (
    <>
      <p className="panel-hint">{t('transitions.hint')}</p>
      <div className="preset-grid">
        {fxOfKind(defs, 'transition').map((def) => (
          <FxCard key={def.id} def={def} active={selectedType === def.id} onClick={() => apply(def.id)} />
        ))}
      </div>
      <div className="preset-grid" style={{ marginTop: 8 }}>
        {TRANSITIONS.filter((x) => x !== 'none').map((type) => (
          <button
            key={type}
            className={`preset-card ${selectedType === type ? 'active' : ''}`}
            draggable
            onDragStart={(e) => e.dataTransfer.setData(DND.transition, type)}
            onClick={once(() => apply(type))}
          >
            <div className="preset-visual">
              <div className="transition-visual" style={{ overflow: 'hidden', borderRadius: 3 }}>
                <div className="photo" style={{ backgroundImage: `url(${sampleUrl('mountain')})`, ...transitionAStyle(type) }} />
                <div className="photo" style={{ backgroundImage: `url(${sampleUrl('street')})`, ...transitionBStyle(type) }} />
              </div>
            </div>
            <div className="preset-label">{t(`transition.${type}` as I18nKey)}</div>
          </button>
        ))}
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------

function FilterThumb({ id }: { id: string }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    void filterThumbnail(id).then((u) => alive && setUrl(u));
    return () => {
      alive = false;
    };
  }, [id]);
  return url ? <img src={url} alt="" className="fx-thumb" /> : <div className="photo" style={{ backgroundImage: `url(${sampleUrl('street')})` }} />;
}

function LookThumb({ look }: { look: Look }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    void lookThumbnail(look).then((u) => alive && setUrl(u));
    return () => {
      alive = false;
    };
  }, [look]);
  return url ? <img src={url} alt="" className="fx-thumb" /> : <Icon name="palette" size={24} />;
}

/** A neutral look carrying only a LUT, for LUT previews. */
function lutLook(lut: LutFile): Look {
  return {
    adjust: { exposure: 0, brightness: 0, contrast: 0, saturation: 0, temperature: 0, tint: 0, hue: 0, highlights: 0, shadows: 0, vignette: 0, blur: 0, sharpen: 0 },
    wheels: { lift: { x: 0, y: 0, l: 0 }, gamma: { x: 0, y: 0, l: 0 }, gain: { x: 0, y: 0, l: 0 } },
    curves: null,
    hsl: null,
    filter: { id: 'none', amount: 100 },
    lut: { path: lut.path, name: lut.name, amount: 100 },
    effects: [],
  };
}

function MyLuts({ selection }: { selection: string[] }) {
  const t = useT();
  const luts = useLuts((s) => s.luts);
  return (
    <>
      <div className="mods-section-title ws-row" style={{ marginBottom: 6 }}>
        <span>{t('luts.title')}</span>
        <span style={{ display: 'flex', gap: 4 }}>
          <button className="btn small" onClick={() => void addLutsViaDialog()}>
            <Icon name="plus" size={13} />
            {t('luts.add')}
          </button>
          <button className="btn small" title={t('luts.folder')} onClick={() => api.openLutsFolder()}>
            <Icon name="folder" size={13} />
          </button>
        </span>
      </div>
      {luts.length > 0 && (
        <div className="preset-grid">
          {luts.map((l) => (
            <button
              key={l.path}
              className="preset-card"
              onClick={once(() => void applyLutToClips(selection, l))}
              onContextMenu={(e) => {
                e.preventDefault();
                openContextMenu(e.clientX, e.clientY, [{ label: t('common.delete'), onClick: () => void removeLutFromLibrary(l) }]);
              }}
              title={l.name}
            >
              <div className="preset-visual">
                <LookThumb look={lutLook(l)} />
                <span className="fx-badge">LUT</span>
              </div>
              <div className="preset-label">{l.name}</div>
            </button>
          ))}
        </div>
      )}
    </>
  );
}

function MyLooks({ selection }: { selection: string[] }) {
  const t = useT();
  const looks = usePresets((s) => s.looks);
  if (looks.length === 0) return null;
  return (
    <>
      <div className="mods-section-title">{t('presets.myLooks')}</div>
      <div className="preset-grid">
        {looks.map((p) => (
          <button
            key={p.id}
            className="preset-card"
            draggable
            onDragStart={(e) => e.dataTransfer.setData(DND.filter, `my:${p.id}`)}
            onClick={once(() => void applyLookPreset(selection, p.id))}
            onContextMenu={(e) => presetMenu(e, 'looks', p.id)}
            title={t('presets.cardHint')}
          >
            <div className="preset-visual">
              <LookThumb look={p.look} />
              {p.look.effects.length > 0 && <span className="fx-badge">FX</span>}
            </div>
            <div className="preset-label">{p.name}</div>
          </button>
        ))}
      </div>
      <div className="mods-section-title">{t('presets.builtIn')}</div>
    </>
  );
}

function FiltersPanel() {
  const t = useT();
  const selection = useEditor((s) => s.selection);
  const selectedFilter = useEditor((s) => {
    const id = s.selection[0];
    for (const tr of s.project.tracks) for (const c of tr.clips) if (c.id === id) return c.filter.id;
    return null;
  });
  return (
    <>
      <p className="panel-hint">{t('filters.hint')}</p>
      <MyLooks selection={selection} />
      <MyLuts selection={selection} />
      <div className="preset-grid">
        {FILTERS.map((f) => (
          <button
            key={f.id}
            className={`preset-card ${selectedFilter === f.id ? 'active' : ''}`}
            draggable
            onDragStart={(e) => e.dataTransfer.setData(DND.filter, f.id)}
            onClick={once(() => applyFilter(selection, f.id))}
          >
            <div className="preset-visual">
              <FilterThumb id={f.id} />
            </div>
            <div className="preset-label">{t(`filter.${f.id}` as I18nKey)}</div>
          </button>
        ))}
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------

const COLORS = ['#000000', '#ffffff', '#1e88e5', '#e53935', '#43a047', '#fdd835', '#8e24aa', '#fb8c00', '#00acc1', '#ec407a', '#6d4c41', '#37474f'];

const SHAPES: ShapeKind[] = ['rect', 'pill', 'ellipse', 'ring', 'triangle', 'hexagon', 'star', 'burst', 'heart', 'arrow', 'line', 'bubble', 'check', 'cross'];

function ShapeIcon({ kind }: { kind: ShapeKind }) {
  const p: Record<ShapeKind, string> = {
    rect: 'M8 14h48v36H8z',
    ellipse: 'M32 12a24 20 0 1 0 0.01 0z',
    triangle: 'M32 10l26 44H6z',
    star: 'M32 8l7 16 17 1-13 11 4 17-15-9-15 9 4-17-13-11 17-1z',
    arrow: 'M6 26h34V14l18 18-18 18V38H6z',
    line: 'M6 29h52v6H6z',
    bubble: 'M10 10h44a6 6 0 016 6v22a6 6 0 01-6 6H24l-10 10V44h-4a6 6 0 01-6-6V16a6 6 0 016-6z',
    pill: 'M18 20h28a12 12 0 010 24H18a12 12 0 010-24z',
    heart: 'M32 54C14 41 6 31 8 21c2-9 14-13 24-3 10-10 22-6 24 3 2 10-6 20-24 33z',
    burst: 'M32 4l5 12 11-7-2 13 13 1-9 9 9 9-13 1 2 13-11-7-5 12-5-12-11 7 2-13-13-1 9-9-9-9 13-1-2-13 11 7z',
    hexagon: 'M32 6l23 13v26L32 58 9 45V19z',
    ring: 'M32 8a24 24 0 100 48 24 24 0 000-48zm0 9a15 15 0 110 30 15 15 0 010-30z',
    check: 'M6 34l9-9 12 12 23-26 9 9-32 35z',
    cross: 'M14 6l18 18L50 6l8 8-18 18 18 18-8 8-18-18-18 18-8-8 18-18L6 14z',
  };
  return (
    <svg viewBox="0 0 64 64" width="56" height="56">
      <path d={p[kind]} fill="currentColor" />
    </svg>
  );
}

const STICKERS = [
  '😀', '😂', '😍', '🥳', '😎', '🤩', '😮', '😢', '😡', '🤔', '👍', '👎', '👏', '🙌', '🔥', '✨',
  '⭐', '💥', '💯', '❤️', '💔', '💖', '💬', '💡', '🎉', '🎊', '🎁', '🎂', '🎵', '🎬', '📷', '🎮',
  '⚡', '☀️', '🌙', '🌈', '❄️', '🌊', '🍕', '☕', '🚀', '✈️', '🏆', '⚽', '🐶', '🐱', '🌸', '🍀',
  '👀', '✅', '❌', '⚠️', '➡️', '⬇️', '📍', '🔔',
];

function ElementsPanel() {
  const t = useT();
  const defs = useFx((s) => s.defs);
  const generators = fxOfKind(defs, 'generator');
  const overlays = generators.filter((d) => d.category !== 'background');
  const backgrounds = generators.filter((d) => d.category === 'background');
  return (
    <>
      <div className="mods-section-title" style={{ marginTop: 0 }}>
        {t('elements.overlays')}
      </div>
      <p className="panel-hint">{t('elements.overlaysHint')}</p>
      <div className="preset-grid">
        {overlays.map((def) => (
          <FxCard key={def.id} def={def} onClick={() => addOverlayClip(def.id)} />
        ))}
      </div>
      <div className="mods-section-title">{t('elements.backgrounds')}</div>
      <div className="preset-grid">
        {backgrounds.map((def) => (
          <FxCard key={def.id} def={def} onClick={() => addOverlayClip(def.id)} />
        ))}
      </div>
      <div className="mods-section-title">{t('elements.stickers')}</div>
      <div className="sticker-grid">
        {STICKERS.map((emoji) => (
          <button
            key={emoji}
            className="sticker"
            draggable
            onDragStart={(e) => e.dataTransfer.setData(DND.element, JSON.stringify({ kind: 'sticker', emoji }))}
            onClick={once(() => addSticker(emoji))}
          >
            {emoji}
          </button>
        ))}
      </div>
      <div className="mods-section-title">{t('elements.adjustment')}</div>
      <button
        className="preset-card adjustment-card"
        draggable
        onDragStart={(e) => e.dataTransfer.setData(DND.element, JSON.stringify({ kind: 'adjustment' }))}
        onClick={once(() => addAdjustmentClip())}
      >
        <div className="preset-label">
          <Icon name="layers" size={16} /> {t('elements.adjustmentHint')}
        </div>
      </button>
      <div className="mods-section-title">{t('elements.shapes')}</div>
      <div className="preset-grid">
        {SHAPES.map((kind) => (
          <button
            key={kind}
            className="preset-card"
            draggable
            onDragStart={(e) => e.dataTransfer.setData(DND.element, JSON.stringify({ kind: 'shape', shape: kind }))}
            onClick={once(() => addShapeClip(kind))}
          >
            <div className="preset-visual photo-dim shape-visual" style={{ backgroundImage: `url(${sampleUrl('mountain')})` }}>
              <ShapeIcon kind={kind} />
            </div>
            <div className="preset-label">{t(`shape.${kind}` as I18nKey)}</div>
          </button>
        ))}
      </div>
      <div className="mods-section-title">{t('elements.colors')}</div>
      <p className="panel-hint">{t('elements.hint')}</p>
      <div className="preset-grid">
        {COLORS.map((c) => (
          <button
            key={c}
            className="preset-card"
            draggable
            onDragStart={(e) => e.dataTransfer.setData(DND.color, c)}
            onClick={once(() => addColorClip(c))}
          >
            <div className="preset-visual" style={{ background: c }} />
            <div className="preset-label">
              {t('elements.solid')} {c.toUpperCase()}
            </div>
          </button>
        ))}
      </div>
    </>
  );
}
