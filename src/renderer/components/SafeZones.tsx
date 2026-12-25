// Safe-zones overlay (batch B, B1a). A DOM layer portalled into the preview stage and laid exactly over the rendered
// frame (the canvas box), so it follows resizes and letterboxing. Not part of the canvas: never in an export or a snapshot.
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useT } from '../i18n';
import { useEditor } from '../store/editor';
import { isVertical916, useSafeZones, zoneName, ZONES } from '../store/safezones';

interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

export function SafeZones() {
  const t = useT();
  const platform = useSafeZones((s) => s.platform);
  const w = useEditor((s) => s.project.settings.width);
  const h = useEditor((s) => s.project.settings.height);
  const shown = platform !== 'off' && isVertical916(w, h);
  const [host, setHost] = useState<HTMLElement | null>(null);
  const [box, setBox] = useState<Box | null>(null);

  useEffect(() => {
    if (!shown) return;
    let stage: HTMLElement | null = null;
    let canvas: HTMLElement | null = null;
    const ro = new ResizeObserver(() => measure());
    const mo = new MutationObserver(() => measure());
    function measure() {
      if (!canvas) return;
      const next = { left: canvas.offsetLeft, top: canvas.offsetTop, width: canvas.offsetWidth, height: canvas.offsetHeight };
      setBox((b) => (b && b.left === next.left && b.top === next.top && b.width === next.width && b.height === next.height ? b : next));
    }
    function find() {
      const s = document.querySelector<HTMLElement>('.preview-stage');
      const c = s?.querySelector<HTMLElement>('.preview-canvas') ?? null;
      if (s === stage && c === canvas) return;
      ro.disconnect();
      mo.disconnect();
      stage = s;
      canvas = c;
      setHost(s);
      if (s && c) {
        ro.observe(s);
        ro.observe(c);
        mo.observe(c, { attributes: true, attributeFilter: ['style'] });
        measure();
      }
    }
    find();
    const poll = window.setInterval(find, 500);
    return () => {
      window.clearInterval(poll);
      ro.disconnect();
      mo.disconnect();
    };
  }, [shown]);

  if (!shown || !host || !box || box.width <= 0) return null;
  const z = ZONES[platform];
  const pct = (v: number) => `${v * 100}%`;
  return createPortal(
    <div className="sz" data-platform={platform} style={{ left: box.left, top: box.top, width: box.width, height: box.height }} aria-hidden="true">
      <div className="sz-area" data-zone="top" style={{ left: 0, right: 0, top: 0, height: pct(z.top) }} />
      <div className="sz-area" data-zone="bottom" style={{ left: 0, right: 0, bottom: 0, height: pct(z.bottom) }} />
      <div className="sz-area" data-zone="left" style={{ left: 0, width: pct(z.left), top: pct(z.top), bottom: pct(z.bottom) }} />
      <div className="sz-area" data-zone="right" style={{ right: 0, width: pct(z.right), top: pct(z.top), bottom: pct(z.bottom) }} />
      <span className="sz-label" style={{ top: `calc(${pct(z.top)} + 4px)`, left: `calc(${pct(z.left)} + 6px)` }}>
        {zoneName(platform, t)}
      </span>
    </div>,
    host,
  );
}
