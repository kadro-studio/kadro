// What the preview shows while nothing is on the timeline: the shape of the video, the way to add files, ready
// templates and recent projects; once files are added, how to put them on the timeline. A part of the window and
// not a dialog: the menus, the other panels and dropped files work as always. start.css fits it to the room.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { loadProjectFonts } from '../engine/fonts';
import { projectThumbnail } from '../engine/fx/thumbs';
import { useLang, useT, type Lang } from '../i18n';
import { shortcutLabel } from '../keymap';
import { openDialog, openProjectFile, setProjectShape } from '../store/actions';
import { builtinTemplates } from '../store/builtinTemplates';
import { useEditor } from '../store/editor';
import { importViaDialog } from '../store/media';
import { usePrefs } from '../store/prefs';
import { startFromTemplate, type TemplateEntry } from '../store/templates';
import { useWeakPc } from '../store/weakpc';
import { Icon } from '../ui/Icon';
import { FORMATS, Shape } from './NewProjectDialog';
import { previewTime } from './TemplateDialogs';

/** The shapes most videos are made in; the others are in File → New. */
const SHAPES = FORMATS.filter((f) => ['1920x1080', '1080x1920', '1080x1080'].includes(f.id));

/** There is nothing to play here, so Space and Enter press the button that has the focus and go no further. */
function keepPressKeys(e: KeyboardEvent): void {
  if ((e.key === ' ' || e.key === 'Enter') && !e.ctrlKey && !e.altKey && !e.metaKey) e.stopPropagation();
}

export function StartPanel() {
  const t = useT();
  const hasMedia = useEditor((s) => s.project.media.length > 0);
  usePrefs((p) => p.keymap); // the hint names the key of "Add files"
  const panel = useRef<HTMLDivElement>(null);
  // The panel changes when files come: it is read from its top again, wherever it was scrolled to.
  useLayoutEffect(() => {
    const box = panel.current?.parentElement;
    if (box) box.scrollTop = 0;
  }, [hasMedia]);
  return (
    <div ref={panel} className={`start-panel ${hasMedia ? 'next' : 'first'}`} onKeyDown={keepPressKeys}>
      <img className="empty-logo" src="./logo.png" alt="" draggable={false} />
      {!hasMedia && <h2>{t('start.title')}</h2>}
      {!hasMedia && <ShapeCards />}
      <h3>{hasMedia ? t('preview.nextTitle') : t('preview.emptyTitle')}</h3>
      <div className="start-hint">{hasMedia ? t('preview.nextHint') : t('preview.emptyHint', { key: shortcutLabel('import') || '—' })}</div>
      {hasMedia && <ShapeCards />}
      {!hasMedia && (
        <div className="start-actions">
          <button className="btn start-add" onClick={() => void importViaDialog()}>
            <Icon name="import" size={16} />
            {t('media.import')}
          </button>
          <button className="btn start-open" onClick={() => void openProjectFile()}>
            {t('menu.open')}
          </button>
        </div>
      )}
      {!hasMedia && <RecentProjects />}
      {!hasMedia && <TemplateTiles />}
      <button className="btn empty-template" onClick={() => openDialog('templates')}>
        <Icon name="layers" size={15} />
        {t('tpl.start')}
      </button>
    </div>
  );
}

/**
 * One press gives the open project its shape. A size none of the cards has is named under them. In a small preview
 * start.css leaves a part of a card's words out, so each card says all of them to a screen reader and in its hint. The
 * hint is on a part of its own (.start-tip), which start.css takes away where the card shows all its words itself.
 */
function ShapeCards() {
  const t = useT();
  const auto = useEditor((s) => s.project.autoFormat === true);
  const { width, height, fps } = useEditor((s) => s.project.settings);
  const active = auto ? 'auto' : `${width}x${height}`;
  const autoSays = `${t('np.auto')}\n${t('np.autoSub')}`;
  return (
    <>
      <div className="start-shapes" role="group" aria-label={t('np.format')}>
        {SHAPES.map((f) => {
          const says = `${t(f.title)}\n${f.sub}`;
          const ratio = `${f.w}:${f.h}`;
          return (
            <button key={f.id} className={`start-card ${active === f.id ? 'active' : ''}`} aria-pressed={active === f.id} aria-label={says} onClick={() => setProjectShape(f.id)}>
              <div className="start-pic">
                <Shape w={f.w} h={f.h} size={30} />
              </div>
              <strong>{t(f.title)}</strong>
              <span className="start-sub">
                {ratio}
                <span className="start-size">{f.sub.slice(ratio.length)}</span>
              </span>
              <span className="start-tip" title={says} />
            </button>
          );
        })}
        <button className={`start-card start-auto ${auto ? 'active' : ''}`} aria-pressed={auto} aria-label={autoSays} onClick={() => setProjectShape('auto')}>
          <div className="start-pic">
            <Icon name="sparkles" size={22} />
          </div>
          <strong>{t('np.auto')}</strong>
          <span className="start-sub">{t('np.autoSub')}</span>
          <span className="start-tip" title={autoSays} />
        </button>
      </div>
      {!auto && !SHAPES.some((f) => f.id === active) && <div className="start-now">{t('start.now', { w: width, h: height, fps })}</div>}
    </>
  );
}

// The built-in templates and their pictures are kept for as long as the app runs: the panel comes back with every
// new project, and a picture is found again only for the very same template objects (their clips get new ids when built).
let built: { lang: Lang; list: TemplateEntry[] } | null = null;
const pictures = new Map<string, string>();

function templatesIn(lang: Lang): TemplateEntry[] {
  if (built?.lang !== lang) {
    pictures.clear();
    built = { lang, list: builtinTemplates() };
  }
  return built.list;
}

/** The built-in templates: one press starts a finished edit that only lacks the user's own clips. */
function TemplateTiles() {
  const t = useT();
  const lang = useLang((s) => s.lang);
  const weak = useWeakPc((s) => s.on);
  const list = useMemo(() => templatesIn(lang), [lang]);
  const [, setDrawn] = useState(0);

  // A picture is a frame drawn by the GPU, so the tiles appear with an icon first and the pictures follow one by
  // one, each in a moment when the window has nothing else to do. The fonts of the titles come before it:
  // projectThumbnail keeps the picture it made, and one drawn too early would keep the wrong letters.
  useEffect(() => {
    if (weak) return; // a slow computer keeps the icons
    let stopped = false;
    let idle = 0;
    const whenIdle = (fn: () => void) => {
      idle = requestIdleCallback(() => {
        if (!stopped) fn();
      });
    };
    const draw = (i: number): void => {
      const e = list[i];
      if (!e) return;
      if (pictures.has(e.path)) return draw(i + 1);
      whenIdle(() => {
        void loadProjectFonts(e.data.project).then(() => {
          if (stopped) return;
          whenIdle(() => {
            const url = projectThumbnail(e.data.project, previewTime(e.duration), true);
            if (url) {
              pictures.set(e.path, url);
              setDrawn((n) => n + 1);
            }
            draw(i + 1);
          });
        });
      });
    };
    draw(0);
    return () => {
      stopped = true;
      cancelIdleCallback(idle);
    };
  }, [list, weak]);

  return (
    <div className="start-templates">
      <h4>{t('start.templates')}</h4>
      <div className="start-tiles">
        {list.map((e) => {
          const url = weak ? undefined : pictures.get(e.path);
          return (
            <button key={e.path} className="start-tpl" title={e.name} onClick={() => void startFromTemplate(e)}>
              <div className="start-tpl-pic">{url ? <img src={url} alt="" draggable={false} /> : <Icon name="layers" size={22} />}</div>
              <span className="start-tpl-name">{e.name}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function RecentProjects() {
  const t = useT();
  const recent = usePrefs((p) => p.recent);
  if (recent.length === 0) return null;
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
