import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../api';
import { BUNDLED_FONTS, fontLabel, listSystemFonts, type FontCategory } from '../engine/fonts';
import { useT, type I18nKey } from '../i18n';
import { addUserFonts, removeUserFont, useUserFonts } from '../store/userFonts';
import { FONT_LIST_HEIGHT, placeFontMenu, type FontMenuPlace } from './fitWindow';
import { Icon } from './Icon';

const ORDER: FontCategory[] = ['custom', 'sans', 'serif', 'display', 'script', 'mono', 'system'];

/**
 * Font chooser: the user's own fonts, bundled title fonts by category, then the system's fonts. The list is drawn in
 * <body>: the panel it belongs to scrolls and would cut it off (fitWindow.ts says where it stands).
 */
export function FontPicker({ label, value, onChange }: { label: string; value: string; onChange: (family: string) => void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [system, setSystem] = useState<string[]>([]);
  const custom = useUserFonts((s) => s.fonts);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<FontMenuPlace | null>(null);

  // The list is first drawn unseen, measured and placed before the window is painted. offsetHeight is its layout
  // size: getBoundingClientRect would include the scale its pop-in animation has now.
  useLayoutEffect(() => {
    if (!open || !button.current || !menu.current || !list.current) {
      setPlace(null);
      return;
    }
    const frame = menu.current.offsetHeight - list.current.offsetHeight;
    setPlace(placeFontMenu(button.current.getBoundingClientRect(), frame, { width: window.innerWidth, height: window.innerHeight }));
  }, [open]);

  useEffect(() => {
    if (!open) return;
    void listSystemFonts().then(setSystem);
    const top = button.current?.getBoundingClientRect().top ?? 0;
    const onDown = (e: PointerEvent) => {
      // Clicks in an in-app dialog (e.g. confirming a removal) keep the list open.
      const target = e.target as Node;
      if (!root.current?.contains(target) && !menu.current?.contains(target) && !(e.target as Element).closest?.('.prompt-backdrop')) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('.prompt-backdrop')) {
        e.stopPropagation();
        setOpen(false);
      }
    };
    // Its place was right for the window and the panel as they were. The list's own scrolling leaves the button still.
    const onScroll = () => {
      if (Math.abs((button.current?.getBoundingClientRect().top ?? top) - top) >= 1) setOpen(false);
    };
    const onResize = () => setOpen(false);
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
    };
  }, [open]);

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const taken = new Set([...custom.map((f) => f.family.toLowerCase()), ...BUNDLED_FONTS.map((f) => f.label.toLowerCase())]);
    const all = [
      ...custom.map((f) => ({ family: f.family, label: f.family, category: 'custom' as FontCategory })),
      ...BUNDLED_FONTS.map((f) => ({ family: f.family, label: f.label, category: f.category })),
      ...system.filter((s) => !taken.has(s.toLowerCase())).map((s) => ({ family: s, label: s, category: 'system' as FontCategory })),
    ].filter((f) => !q || f.label.toLowerCase().includes(q));
    return ORDER.map((c) => ({ category: c, fonts: all.filter((f) => f.category === c) })).filter((g) => g.fonts.length > 0);
  }, [query, system, custom]);

  return (
    <div className="field font-picker" ref={root}>
      <label className="field-label">{label}</label>
      <button ref={button} className="font-trigger" onClick={() => setOpen(!open)} style={{ fontFamily: `"${value}"` }}>
        <span>{fontLabel(value)}</span>
        <Icon name="chevronDown" size={14} />
      </button>
      {open &&
        createPortal(
          <div
            ref={menu}
            className="font-menu"
            // Unseen by its opacity, not by visibility: the search field has to take the focus at once.
            style={place ? { left: place.left, width: place.width, top: place.top, bottom: place.bottom } : { left: 0, top: 0, opacity: 0 }}
          >
            <div className="font-top">
              <input className="text-input font-search" autoFocus placeholder={t('font.search')} value={query} onChange={(e) => setQuery(e.target.value)} />
              <button className="btn small" title={t('fonts.add')} onClick={() => void addUserFonts()}>
                <Icon name="plus" size={14} />
              </button>
              <button className="btn small" title={t('fonts.folder')} onClick={() => api.openFontsFolder()}>
                <Icon name="folder" size={14} />
              </button>
            </div>
            <div className="font-list" ref={list} style={{ maxHeight: place?.listHeight ?? FONT_LIST_HEIGHT }}>
              {groups.map((g) => (
                <div key={g.category}>
                  <div className="font-group">{t(`font.cat.${g.category}` as I18nKey)}</div>
                  {g.fonts.map((f) => (
                    <div key={`${g.category}:${f.family}`} className={`font-item ${f.family === value ? 'active' : ''}`}>
                      <button
                        className="font-item-name"
                        style={{ fontFamily: `"${f.family}"` }}
                        onClick={() => {
                          onChange(f.family);
                          setOpen(false);
                        }}
                      >
                        {f.label}
                      </button>
                      {g.category === 'custom' && (
                        <button className="font-item-remove" title={t('fonts.remove')} onClick={() => void removeUserFont(f.family)}>
                          <Icon name="close" size={12} />
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              ))}
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
