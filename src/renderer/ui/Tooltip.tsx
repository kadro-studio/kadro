import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { placeTip, type TipPlace, type TipRect } from './tipPlace';

interface Tip {
  text: string;
  anchor: TipRect;
}

const DELAY = 450;

/**
 * Replaces the browser's native title tooltips with styled ones: on hover the
 * element's title moves to data-tip (so the native one never shows) and is
 * drawn by this host instead.
 */
export function TooltipHost() {
  const [tip, setTip] = useState<Tip | null>(null);
  const [placed, setPlaced] = useState<{ tip: Tip; at: TipPlace } | null>(null);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let timer = 0;
    let target: HTMLElement | null = null;
    const hide = () => {
      window.clearTimeout(timer);
      target = null;
      setTip(null);
    };
    const over = (e: PointerEvent) => {
      const el = (e.target as Element | null)?.closest?.('[title], [data-tip]') as HTMLElement | null;
      if (el === target) return;
      hide();
      if (!el) return;
      const title = el.getAttribute('title');
      if (title !== null) {
        el.dataset.tip = title;
        el.removeAttribute('title');
      }
      const text = el.dataset.tip ?? '';
      if (!text.trim()) return;
      target = el;
      timer = window.setTimeout(() => {
        if (target !== el || !el.isConnected) return;
        const r = el.getBoundingClientRect();
        setTip({ text, anchor: { left: r.left, top: r.top, right: r.right, bottom: r.bottom } });
      }, DELAY);
    };
    window.addEventListener('pointerover', over, true);
    window.addEventListener('pointerdown', hide, true);
    window.addEventListener('wheel', hide, true);
    window.addEventListener('keydown', hide, true);
    window.addEventListener('blur', hide);
    window.addEventListener('resize', hide);
    return () => {
      hide();
      window.removeEventListener('pointerover', over, true);
      window.removeEventListener('pointerdown', hide, true);
      window.removeEventListener('wheel', hide, true);
      window.removeEventListener('keydown', hide, true);
      window.removeEventListener('blur', hide);
      window.removeEventListener('resize', hide);
    };
  }, []);

  // The size of a hint depends on its text. It is drawn once unseen, measured, and given its place before the
  // window is painted, so it never shows in a wrong place and never leaves the window (tipPlace.ts).
  useLayoutEffect(() => {
    const el = box.current;
    if (!tip || !el) return;
    const r = el.getBoundingClientRect();
    const size = { width: Math.ceil(r.width), height: Math.ceil(r.height) };
    setPlaced({ tip, at: placeTip(tip.anchor, size, { width: window.innerWidth, height: window.innerHeight }) });
  }, [tip]);

  if (!tip) return null;
  const at = placed?.tip === tip ? placed.at : null;
  return (
    <div
      ref={box}
      className={`tooltip ${at?.below ? 'below' : ''}`}
      style={at ? { left: at.left, top: at.top } : { left: 0, top: 0, visibility: 'hidden' }}
    >
      {tip.text}
    </div>
  );
}
