// Command palette (Ctrl+K): a search box over the keyboard commands and the other entries of the title-bar menus
// (commands.ts), plus the installed effects and transitions. Keyboard only works: the field is focused on open and
// keeps the focus (Tab and a mouse press on the box do not take it away), ↑/↓ move, Enter runs, Esc closes.
import { useEffect, useMemo, useRef, useState } from 'react';
import { commandAvailable, commandState, menus, runCommand } from '../commands';
import { addEffect, applyTransitionTo } from '../store/actions';
import { useEditor } from '../store/editor';
import { TRANSITIONS } from '../core/effects';
import { OLD_NAMES } from '../core/oldNames';
import { findClip } from '../core/project';
import { searchNorm } from '../core/searchNorm';
import { fxOfKind, useFx } from '../engine/fx/registry';
import { fxName } from '../engine/fx/types';
import { en } from '../i18n/en';
import { t, useLang, type I18nKey } from '../i18n';
import { COMMANDS, bindingsOf, commandFor, comboFromEvent, comboLabel } from '../keymap';
import { usePrefs } from '../store/prefs';
import { closePalette, usePalette } from '../store/palette';
import { SIMPLE_HIDDEN_COMMANDS } from '../ui/simple';

interface Row {
  key: string;
  label: string;
  tag: string;
  shortcut: string;
  search: string;
  available: boolean;
  run: () => void;
}

/**
 * Rows whose text holds every word of the query (all rows for an empty one). Those that can be used now come first, the
 * dimmed ones after them; in each group label-prefix matches first, then list order. Exported for checks.
 */
export function filterRows<T extends { label: string; search: string; available: boolean }>(rows: T[], query: string): T[] {
  const words = searchNorm(query).split(/\s+/).filter(Boolean);
  const hits = rows.filter((r) => words.every((w) => r.search.includes(w)));
  const rank = (r: T) => (r.available ? 0 : 2) + (words.length > 0 && searchNorm(r.label).startsWith(words[0]) ? 0 : 1);
  return hits
    .map((r, i) => ({ r, i }))
    .sort((a, b) => rank(a.r) - rank(b.r) || a.i - b.i)
    .map((x) => x.r);
}

/**
 * Whether a key press in the field is the palette's own shortcut, which closes it. A key that types text is not:
 * with the palette on a plain letter key, that letter must still reach the query. Exported for checks.
 */
export function closesPalette(e: KeyboardEvent): boolean {
  if (e.isComposing || !(e.ctrlKey || e.altKey || e.metaKey || e.key.length > 1)) return false;
  const combo = comboFromEvent(e);
  return !!combo && commandFor(combo) === 'palette';
}

/** Every row of the palette, as things are right now. Exported for checks. */
export function buildRows(lang: 'uk' | 'ru' | 'en', keymap: Record<string, string[]>): Row[] {
  const rows: Row[] = [];
  const simple = usePrefs.getState().simpleMode;
  for (const c of COMMANDS) {
    if (c.id === 'escape' || c.id === 'palette') continue;
    if (simple && SIMPLE_HIDDEN_COMMANDS.has(c.id)) continue;
    const label = t(c.label);
    const shortcut = bindingsOf(c.id, keymap).map(comboLabel).join(' / ');
    rows.push({
      key: `cmd:${c.id}`,
      label,
      tag: commandState(c.id),
      shortcut,
      search: searchNorm(`${label} ${en[c.label]} ${shortcut} ${OLD_NAMES[c.id] ?? ''}`),
      available: commandAvailable(c.id),
      run: () => runCommand(c.id),
    });
  }
  // What the menus offer beside the keyboard commands, dimmed when it is grey there.
  for (const item of menus().flatMap((m) => m.items())) {
    if (item.separator || !item.palette) continue;
    const { id, label, names } = item.palette;
    rows.push({
      key: `menu:${id}`,
      label,
      tag: item.checked === undefined ? '' : t(item.checked ? 'zones.stateOn' : 'zones.stateOff'),
      shortcut: item.shortcut ?? '',
      search: searchNorm(`${label} ${names} ${item.shortcut ?? ''}`),
      available: !item.disabled,
      run: item.onClick,
    });
  }
  const st = useEditor.getState();
  const defs = useFx.getState().defs;
  // An effect goes to every selected clip that can take one; addEffect skips sound clips, colour clips and locked
  // tracks, and with none left only shows a message, so the rows are dimmed then.
  const canEffect = st.selection.some((id) => {
    const f = findClip(st.project, id);
    return !!f && f.clip.type !== 'audio' && f.clip.type !== 'color' && !f.track.locked;
  });
  for (const d of fxOfKind(defs, 'effect')) {
    const label = t('palette.effect', { name: fxName(d, lang) });
    const names = [d.name, d.nameRu, d.nameUk].filter(Boolean).join(' ');
    rows.push({
      key: `effect:${d.id}`,
      label,
      tag: '',
      shortcut: '',
      search: searchNorm(`${label} ${names} effect`),
      available: canEffect,
      run: () => addEffect(useEditor.getState().selection, d.id),
    });
  }
  // A transition goes to every selected clip that can take one, as in the Transitions panel; applyTransitionTo
  // skips sound clips and locked tracks, so the rows are dimmed when no selected clip can.
  const canTransition = st.selection.some((id) => {
    const f = findClip(st.project, id);
    return !!f && f.clip.type !== 'audio' && !f.track.locked;
  });
  const transitionRow = (id: string, name: string, names: string): Row => {
    const label = t('palette.transition', { name });
    return {
      key: `transition:${id}`,
      label,
      tag: '',
      shortcut: '',
      search: searchNorm(`${label} ${names} transition`),
      available: canTransition,
      run: () => applyTransitionTo(useEditor.getState().selection, id),
    };
  };
  // The basic transitions (core/effects.ts) are not in the effect registry: the panel adds them by hand too.
  for (const x of TRANSITIONS) {
    if (x === 'none') continue;
    const key = `transition.${x}` as I18nKey;
    rows.push(transitionRow(x, t(key), en[key]));
  }
  for (const d of fxOfKind(defs, 'transition')) {
    // A mod's transition with the id of a basic one is drawn as the basic one (core/scene.ts), which has its row above.
    if ((TRANSITIONS as readonly string[]).includes(d.id)) continue;
    rows.push(transitionRow(d.id, fxName(d, lang), [d.name, d.nameRu, d.nameUk].filter(Boolean).join(' ')));
  }
  return rows;
}

export function CommandPalette() {
  const open = usePalette((s) => s.open);
  if (!open) return null;
  return <PaletteBody />;
}

function PaletteBody() {
  const lang = useLang((s) => s.lang);
  const keymap = usePrefs((p) => p.keymap);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const all = useMemo(() => buildRows(lang, keymap), [lang, keymap]);
  const rows = useMemo(() => filterRows(all, query), [all, query]);
  // The highlight lives on available rows only. They come first (filterRows), so by default it is on the first row.
  const enabled = useMemo(() => rows.map((r, i) => (r.available ? i : -1)).filter((i) => i >= 0), [rows]);
  const cur = enabled.includes(active) ? active : (enabled[0] ?? -1);

  useEffect(() => inputRef.current?.focus(), []);
  useEffect(() => {
    setActive(-1);
    // A new query starts at the top, also when the highlighted place stays the same or no row can be used.
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [query]);
  useEffect(() => {
    listRef.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' });
  }, [cur]);

  const runRow = (r: Row | undefined) => {
    if (!r || !r.available) return;
    closePalette();
    // After the palette is gone, so a command that opens a window or takes focus is not disturbed.
    setTimeout(r.run, 0);
  };

  const move = (dir: 1 | -1) => {
    if (enabled.length === 0) return;
    const at = enabled.indexOf(cur);
    setActive(enabled[(at + dir + enabled.length) % enabled.length]);
  };

  return (
    <div
      className="cp-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) closePalette();
      }}
    >
      <div
        className="cp"
        role="dialog"
        aria-label={t('cmd.palette')}
        onMouseDown={(e) => {
          // A press on the hint, the padding or the empty text must not take the focus from the field.
          if (e.target !== inputRef.current) e.preventDefault();
        }}
      >
        <input
          ref={inputRef}
          className="text-input cp-input"
          role="combobox"
          aria-expanded="true"
          aria-controls="cp-list"
          aria-activedescendant={cur >= 0 ? `cp-row-${cur}` : undefined}
          placeholder={t('palette.placeholder')}
          value={query}
          spellCheck={false}
          autoComplete="off"
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              closePalette();
              return;
            }
            if (e.key === 'Tab') {
              // Nothing else in the palette takes the focus: Tab would move it to the window behind.
              e.preventDefault();
              return;
            }
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              move(e.key === 'ArrowDown' ? 1 : -1);
              return;
            }
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault();
              runRow(rows[cur]);
              return;
            }
            // The palette's own shortcut closes it again (whatever it is bound to).
            if (closesPalette(e.nativeEvent)) {
              e.preventDefault();
              closePalette();
            }
          }}
        />
        <div className="cp-list" id="cp-list" role="listbox" ref={listRef}>
          {rows.length === 0 && <div className="cp-empty">{t('palette.none')}</div>}
          {rows.map((r, i) => (
            <div
              key={r.key}
              id={`cp-row-${i}`}
              role="option"
              data-cmd={r.key}
              aria-selected={i === cur}
              aria-disabled={!r.available}
              className={`cp-row${i === cur ? ' active' : ''}${r.available ? '' : ' off'}`}
              onMouseMove={() => r.available && i !== cur && setActive(i)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => runRow(r)}
            >
              <span className="cp-name">{r.label}</span>
              {r.tag && <span className="cp-tag" data-state={r.tag}>{r.tag}</span>}
              {r.shortcut && <kbd className="cp-key">{r.shortcut}</kbd>}
            </div>
          ))}
        </div>
        <div className="cp-foot">{t('palette.hint')}</div>
      </div>
    </div>
  );
}
