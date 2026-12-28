import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { MenuItems, type MenuEntry } from './ContextMenu';
import { Icon } from './Icon';

/** The space between the button and its menu, and the least space between the menu and the window's edge. */
const GAP = 6;
const EDGE = 8;

/**
 * A button that opens a menu of the actions a bar has no room for or does not show. Used like the app's other
 * menus. Opened with the mouse, the focus stays on the button (as with the File and Edit menus), so Space
 * still plays and pauses, Enter closes the menu again and ↓ or ↑ go into it. Opened with the keys (Enter or ↓
 * on the button, ↑: at the last item), an item has the focus: ↑ ↓ Home End move, Enter or Space chooses one. A
 * press of the mouse never moves the focus into the menu, so an item has it only from the keys and is then
 * highlighted; while the keys are in use, the item under the pointer takes the focus. Esc, a click elsewhere
 * or leaving the window closes the menu, and Tab leaves it. It is drawn in <body>, so a narrow or short panel
 * never cuts it off.
 */
export function MoreMenu({
  items,
  label,
  title = label,
  className = 'icon-btn more-btn',
  menuClassName = 'more-menu',
  place = 'above',
  mark = false,
  children,
}: {
  items: MenuEntry[];
  /** The button's name (read by a screen reader) and, without `title`, its tooltip. */
  label: string;
  /** Tooltip, when it says more than the name. */
  title?: string;
  /** All classes of the button (`active` is added while the menu is open). */
  className?: string;
  /** Classes of the menu beside `menu-dropdown`; one of them has to place it `fixed` (`more-menu` does). */
  menuClassName?: string;
  /** Where the menu opens. `above` and `below` line up its right edge with the button's; `right` lines up the tops. */
  place?: 'above' | 'below' | 'right';
  /** A small dot on the button: something in the menu wants a look. */
  mark?: boolean;
  /** The button's face; without it, three dots. */
  children?: ReactNode;
}) {
  // Open, and where the focus goes: the first or the last item (opened with the keys), or it stays on
  // the button (opened with the mouse).
  const [open, setOpen] = useState<'first' | 'last' | 'button' | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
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

  // On the side asked for, on the opposite one when there is no room there, and always inside the window.
  // Measured by its layout size (offsetWidth/Height): getBoundingClientRect would include the 99 % scale its
  // pop-in animation (styles.css) has at this moment.
  useLayoutEffect(() => {
    if (!open || !menu.current || !button.current) return;
    const b = button.current.getBoundingClientRect();
    const w = menu.current.offsetWidth;
    const h = menu.current.offsetHeight;
    const maxLeft = window.innerWidth - w - EDGE;
    const maxTop = window.innerHeight - h - EDGE;
    let left = b.right - w;
    let top = b.top;
    if (place === 'right') {
      left = b.right + GAP <= maxLeft ? b.right + GAP : b.left - GAP - w;
      top = Math.min(top, maxTop);
    } else {
      const above = b.top - GAP - h;
      const below = b.bottom + GAP;
      const up = place === 'above' ? above >= EDGE : below > maxTop && above >= EDGE;
      top = up ? above : Math.min(below, maxTop);
    }
    setPos({ left: Math.max(EDGE, Math.min(left, maxLeft)), top: Math.max(EDGE, top) });
    if (open !== 'button') focusItem(open === 'last' ? -1 : 0);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      // A left press on the button is left to its click. A right press there closes the menu, as one elsewhere does:
      // the bar the button stands in may open a menu of its own for it.
      if (!menu.current?.contains(target) && (e.button === 2 || !button.current?.contains(target))) close(false);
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
      // The focus goes back to the button, and Tab moves on from there as if the menu were not open.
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
  // highlighted is the one Enter chooses. Opened with the mouse, the focus stays on the button.
  const onMenuPointerMove = (e: React.PointerEvent) => {
    const item = (e.target as Element).closest<HTMLButtonElement>('.menu-item');
    if (item && !item.disabled && item !== document.activeElement && menu.current?.contains(document.activeElement)) item.focus({ preventScroll: true });
  };

  return (
    <>
      <button
        ref={button}
        className={`${className} ${open ? 'active' : ''}`}
        title={title}
        aria-label={label}
        aria-haspopup="true"
        aria-expanded={!!open}
        // A click of the mouse leaves the focus on the button; a click from the keys (Space, where it is not
        // the key that plays) puts it on the first item.
        onClick={(e) => (open ? close(false) : setOpen(e.detail === 0 ? 'first' : 'button'))}
        onKeyDown={(e) => {
          // Tab away from the button closes its menu, as Tab in the menu does.
          if (e.key === 'Tab') {
            if (open) close(false);
            return;
          }
          // Not Space: here, as on every other button, it plays and pauses (commands.ts).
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
        {children ?? <Icon name="more" size={18} />}
        {mark && <span className="more-mark" aria-hidden="true" />}
      </button>
      {open &&
        createPortal(
          <div
            ref={menu}
            className={`menu-dropdown ${menuClassName}`}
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
