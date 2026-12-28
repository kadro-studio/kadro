// A request to edit a title's text: the preview asks, the inspector's text section answers by focusing its field.
import { create } from 'zustand';

export interface TextEditRequest {
  /** The title to edit; null: nothing is asked for. */
  clipId: string | null;
  /** Grows with every request (never 0 in one), so asking for the same title again is a new request. */
  nonce: number;
}

export const useTextEdit = create<TextEditRequest>(() => ({ clipId: null, nonce: 0 }));

export function requestTextEdit(clipId: string): void {
  useTextEdit.setState((s) => ({ clipId, nonce: s.nonce + 1 }));
}

/** The request has been answered: the field has the focus. */
export function consume(): void {
  if (useTextEdit.getState().clipId !== null) useTextEdit.setState({ clipId: null });
}
