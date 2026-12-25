// State of the command palette (Ctrl+K). The element that had focus is remembered so Esc can give it back.
import { create } from 'zustand';
import { useEditor } from './editor';
import { usePrompt } from './prompt';

export const usePalette = create<{ open: boolean }>(() => ({ open: false }));

let returnTo: HTMLElement | null = null;

export function openPalette(): void {
  if (usePalette.getState().open) return;
  // The full-screen preview shows its stage alone: the palette would open unseen and take the keyboard.
  if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
  returnTo = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  usePalette.setState({ open: true });
}

/** Closes the palette; `restoreFocus` is false when the command that just ran opened something that takes focus. */
export function closePalette(restoreFocus = true): void {
  if (!usePalette.getState().open) return;
  usePalette.setState({ open: false });
  const el = returnTo;
  returnTo = null;
  if (restoreFocus && el && el.isConnected && el !== document.body) el.focus({ preventScroll: true });
}

// A question, a tool window or the recovery window that opens while the palette is open would sit under it and take
// the keyboard unseen (the close question comes from the main process, not from a key). The palette gives way and
// leaves the focus to the newcomer.
usePrompt.subscribe((s) => {
  if (s.current) closePalette(false);
});
useEditor.subscribe((s, p) => {
  if ((s.dialog && !p.dialog) || (s.recovery && !p.recovery)) closePalette(false);
});
