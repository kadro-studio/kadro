import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import { TITLE_BAR_HEIGHT } from '../../shared/brand';
import { Icon } from './Icon';

export type MenuEntry =
  | { separator: true }
  | {
      separator?: false;
      label: string;
      shortcut?: string;
      onClick: () => void;
      disabled?: boolean;
      checked?: boolean;
      /** Colour chip shown before the label. */
      swatch?: string;
      /** Small picture shown before the label (e.g. a fade curve). */
      glyph?: React.ReactNode;
    };

interface MenuState {
  menu: { x: number; y: number; items: MenuEntry[] } | null;
}

const useMenu = create<MenuState>(() => ({ menu: null }));

/** Free strip kept between the menu and the left, right and bottom edges of the window. */
const EDGE = 8;
/**
 * The menu starts under the title bar and its strip: over the bar a press would move the window instead of reaching
 * the entry, and the window's own buttons are drawn there.
 */
const TOP = TITLE_BAR_HEIGHT + EDGE;

type OpenMenu = NonNullable<MenuState['menu']>;

export function openContextMenu(x: number, y: number, items: MenuEntry[]): void {
  useMenu.setState({ menu: { x, y, items } });
}

export function closeContextMenu(): void {
  useMenu.setState({ menu: null });
}

export function MenuItems({ items, onDone }: { items: MenuEntry[]; onDone: () => void }) {
  const showChecks = items.some((i) => !i.separator && i.checked !== undefined);
  return (
    <>
      {items.map((item, i) =>
        item.separator ? (
          <div key={i} className="menu-sep" />
        ) : (
          <button
            key={i}
            className="menu-item"
            disabled={item.disabled}
            onClick={() => {
              onDone();
              item.onClick();
            }}
          >
            {showChecks && <span className="check">{item.checked ? <Icon name="check" size={14} /> : null}</span>}
            {item.swatch && <span className="menu-swatch" style={{ background: item.swatch }} />}
            {item.glyph && <span className="menu-glyph">{item.glyph}</span>}
            <span>{item.label}</span>
            {item.shortcut && <span className="shortcut">{item.shortcut}</span>}
          </button>
        ),
      )}
    </>
  );
}

export function ContextMenuHost() {
  const menu = useMenu((s) => s.menu);
  const ref = useRef<HTMLDivElement>(null);
  const [placed, setPlaced] = useState<{ menu: OpenMenu; x: number; y: number; width?: number } | null>(null);

  // A new menu is first drawn unseen in the corner, measured there and only then placed: at the pointer, but whole
  // inside the window and under the title bar. Its size therefore never depends on where the menu before it stood.
  // A menu taller than that room scrolls (.context-menu in styles.css); it is made wider by its scrollbar, so that
  // its rows keep their width (2 px more, because both measured sizes are rounded).
  // Measured by its layout size: getBoundingClientRect would include the 99 % scale its pop-in animation has now.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!menu || !el) {
      setPlaced(null);
      return;
    }
    const bar = el.offsetWidth - el.clientWidth - 2 * el.clientLeft;
    const w = Math.min(el.offsetWidth + (bar > 0 ? bar + 2 : 0), window.innerWidth - 2 * EDGE);
    const h = el.offsetHeight;
    setPlaced({
      menu,
      x: Math.max(EDGE, Math.min(menu.x, window.innerWidth - w - EDGE)),
      y: Math.max(TOP, Math.min(menu.y, window.innerHeight - h - EDGE)),
      width: bar > 0 ? w : undefined,
    });
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const close = (e: Event) => {
      if (ref.current && e.target instanceof Node && ref.current.contains(e.target)) return;
      closeContextMenu();
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && closeContextMenu();
    window.addEventListener('pointerdown', close, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', closeContextMenu);
    // Its place was right for the window as it was.
    window.addEventListener('resize', closeContextMenu);
    return () => {
      window.removeEventListener('pointerdown', close, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', closeContextMenu);
      window.removeEventListener('resize', closeContextMenu);
    };
  }, [menu]);

  if (!menu) return null;
  const at = placed?.menu === menu ? placed : null;
  return (
    <div
      ref={ref}
      className="context-menu"
      style={at ? { left: at.x, top: at.y, width: at.width } : { left: 0, top: TOP, visibility: 'hidden' }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <MenuItems items={menu.items} onDone={closeContextMenu} />
    </div>
  );
}
