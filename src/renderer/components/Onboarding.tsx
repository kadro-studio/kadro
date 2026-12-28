// First run: a welcome screen that asks how much the user has edited before,
// and a short guided tour of the window (Help → Tour repeats it).
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { setLang, useLang, useT, type I18nKey } from '../i18n';
import { setPrefs, usePrefs } from '../store/prefs';
import { toast } from '../store/editor';
import { create } from 'zustand';
import { Icon } from '../ui/Icon';
import { placeTourSpot } from '../ui/fitWindow';
import { Modal } from './Modal';
import { APP_NAME } from '../../shared/brand';

/** Index of the tour step on screen, or null. */
export const useTour = create<{ step: number | null }>(() => ({ step: null }));

export function startTour(): void {
  useTour.setState({ step: 0 });
}

interface Step {
  /** Element to point at; null shows the bubble in the middle. */
  target: string | null;
  title: I18nKey;
  text: I18nKey;
}

const STEPS: Step[] = [
  { target: '.area-left', title: 'tour.media.t', text: 'tour.media.d' },
  { target: '.area-timeline', title: 'tour.timeline.t', text: 'tour.timeline.d' },
  { target: '.area-center', title: 'tour.preview.t', text: 'tour.preview.d' },
  { target: '.area-right', title: 'tour.inspector.t', text: 'tour.inspector.d' },
  { target: '.rail', title: 'tour.tabs.t', text: 'tour.tabs.d' },
  { target: '.export-btn', title: 'tour.export.t', text: 'tour.export.d' },
  { target: '.simple-toggle', title: 'tour.simple.t', text: 'tour.simple.d' },
];

export function WelcomeDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const lang = useLang((s) => s.lang);
  const choose = (simple: boolean, tour: boolean) => {
    setPrefs({ simpleMode: simple, onboarded: true });
    onClose();
    if (tour) setTimeout(startTour, 250);
  };
  /** X, Esc or a click beside the window: the welcome is done, the mode stays as it is, and a toast says where Simple mode is. */
  const dismiss = () => {
    setPrefs({ onboarded: true });
    onClose();
    if (!usePrefs.getState().simpleMode) toast(t('welcome.closedOff'));
  };
  return (
    <Modal title={t('welcome.title', { app: APP_NAME })} onClose={dismiss} width={620}>
      <div className="welcome-langs">
        {(['uk', 'ru', 'en'] as const).map((l) => (
          <button key={l} className={`chip ${lang === l ? 'active' : ''}`} onClick={() => setLang(l)}>
            {{ uk: 'Українська', ru: 'Русский', en: 'English' }[l]}
          </button>
        ))}
      </div>
      <p className="welcome-lead">{t('welcome.lead')}</p>
      <div className="welcome-choices">
        <button className="welcome-card" onClick={() => choose(true, true)}>
          <Icon name="sparkles" size={26} />
          <strong>{t('welcome.new.t')}</strong>
          <span>{t('welcome.new.d')}</span>
        </button>
        <button className="welcome-card" onClick={() => choose(false, false)}>
          <Icon name="scissors" size={26} />
          <strong>{t('welcome.pro.t')}</strong>
          <span>{t('welcome.pro.d')}</span>
        </button>
      </div>
      <p className="panel-hint" style={{ margin: 0, textAlign: 'center' }}>
        {t('welcome.later')}
      </p>
    </Modal>
  );
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Width of the tour's bubble, its distance from the shown area, and the free strip kept between it and the window's edges. */
const BUBBLE_WIDTH = 330;
const BUBBLE_GAP = 16;

/**
 * Where the bubble of a step goes: beside the shown area, otherwise under or over it, whichever holds the whole bubble.
 * Where neither does, it takes the roomier of the two and covers a strip of the area, so that it stays inside the window.
 */
function placeBubble(area: Rect, height: number, vw: number, vh: number): { left: number; top: number } {
  const within = (at: number, size: number, room: number) => Math.max(BUBBLE_GAP, Math.min(room - BUBBLE_GAP - size, at));
  const beside = BUBBLE_WIDTH + 2 * BUBBLE_GAP;
  const right = area.x + area.w;
  if (vw - right >= beside) return { left: right + BUBBLE_GAP, top: within(area.y, height, vh) };
  if (area.x >= beside) return { left: area.x - BUBBLE_GAP - BUBBLE_WIDTH, top: within(area.y, height, vh) };
  const bottom = area.y + area.h;
  const under = vh - bottom;
  const down = under >= height + 2 * BUBBLE_GAP || under >= area.y;
  return {
    left: within(area.x, BUBBLE_WIDTH, vw),
    top: within(down ? bottom + BUBBLE_GAP : area.y - BUBBLE_GAP - height, height, vh),
  };
}

export function TourOverlay() {
  const t = useT();
  const lang = useLang((s) => s.lang);
  const step = useTour((s) => s.step);
  const [rect, setRect] = useState<Rect | null>(null);
  const [height, setHeight] = useState(0);
  const bubble = useRef<HTMLDivElement>(null);
  const current = step === null ? null : STEPS[step];

  // Measured before the step is painted, so the bubble is never seen at a place that is corrected afterwards.
  useLayoutEffect(() => {
    if (!current) return;
    const measure = () => {
      const el = current.target ? document.querySelector(current.target) : null;
      const r = el?.getBoundingClientRect();
      setRect(r && r.width > 0 ? { x: r.x, y: r.y, w: r.width, h: r.height } : null);
      setHeight(bubble.current?.getBoundingClientRect().height ?? 0);
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [current, lang]);

  useEffect(() => {
    if (step === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') useTour.setState({ step: null });
      else if (e.key === 'ArrowRight' || e.key === 'Enter') next();
      else if (e.key === 'ArrowLeft') back();
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  });

  if (step === null || !current) return null;
  const last = step === STEPS.length - 1;
  const next = () => useTour.setState({ step: last ? null : step + 1 });
  const back = () => useTour.setState({ step: Math.max(0, step - 1) });

  const place: React.CSSProperties = rect
    ? placeBubble(rect, height, window.innerWidth, window.innerHeight)
    : { left: '50%', top: '50%', transform: 'translate(-50%, -50%)' };

  return (
    <div className="tour" role="dialog" aria-labelledby="tour-title">
      {rect ? (
        <div className="tour-spot" style={placeTourSpot(rect, { width: window.innerWidth, height: window.innerHeight })} />
      ) : (
        <div className="tour-dim" />
      )}
      <div ref={bubble} className="tour-bubble" style={{ ...place, width: BUBBLE_WIDTH }}>
        <span className="tour-count">{t('tour.count', { n: step + 1, total: STEPS.length })}</span>
        <strong id="tour-title">{t(current.title)}</strong>
        <p>{t(current.text)}</p>
        <div className="tour-actions">
          <button className="link-btn" onClick={() => useTour.setState({ step: null })}>
            {t('tour.skip')}
          </button>
          <span style={{ flex: 1 }} />
          {step > 0 && (
            <button className="btn small" onClick={back}>
              {t('tour.back')}
            </button>
          )}
          <button className="btn small primary" onClick={next}>
            {last ? t('tour.done') : t('tour.next')}
          </button>
        </div>
      </div>
    </div>
  );
}
