// Under a finished export: the file is ready, but the project is not saved yet. A line that says so, and a button.
import { useEffect, useRef } from 'react';
import { useT } from '../i18n';
import { comboFromEvent, commandFor, shortcutLabel } from '../keymap';
import { saveProject } from '../store/actions';
import { isDirty, useEditor } from '../store/editor';
import { usePrefs } from '../store/prefs';
import { usePrompt } from '../store/prompt';

/** Shown while the project has changes that are not saved; nothing once they are. */
export function SaveReminder() {
  const t = useT();
  const dirty = useEditor((s) => isDirty(s));
  // The line names the key: it follows the key settings.
  usePrefs((p) => p.keymap);
  const key = shortcutLabel('save');
  /** The save is under way: its file dialog may be open. */
  const saving = useRef(false);

  const save = async () => {
    if (saving.current) return;
    saving.current = true;
    try {
      await saveProject();
    } finally {
      saving.current = false;
    }
  };

  // The app's shortcuts rest while a dialog is open (commands.ts), so the key named here is heard here, and only while
  // the line is shown. A key the app's own listener has already taken is not taken twice.
  useEffect(() => {
    if (!dirty) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || usePrompt.getState().current) return;
      if ((e.target as HTMLElement | null)?.closest?.('input:not([type=range]):not([type=checkbox]), textarea, select, [contenteditable=true]')) return;
      const combo = comboFromEvent(e);
      if (!combo || commandFor(combo) !== 'save') return;
      e.preventDefault();
      if (!e.repeat) void save();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [dirty]);

  if (!dirty) return null;
  return (
    <div className="save-reminder">
      <span>{key ? t('export.saveHint', { key }) : t('export.saveHintNoKey')}</span>
      <button className="btn small" onClick={() => void save()}>
        {t('export.saveProject')}
      </button>
    </div>
  );
}
