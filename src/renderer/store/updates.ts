// Updates of the installed app (see src/main/updates.ts): a quiet check on start
// when the preference allows it, and a check on request from Help or Preferences.
import { create } from 'zustand';
import type { UpdateStatus } from '../../shared/api';
import { api } from '../api';
import { t } from '../i18n';
import { confirmDiscard } from './actions';
import { toast } from './editor';
import { setPrefs, usePrefs } from './prefs';

const START_DELAY = 8000;

/** The edition of Simple mode this version has (the preference `simpleSeen` holds the one the person knows). */
const SIMPLE_EDITION = 2;

interface Updates {
  status: UpdateStatus;
  /** "Later" was chosen for the version found. */
  dismissed: boolean;
  /** The version the app was just updated to, until its card is closed. */
  updatedTo: string | null;
  /** Someone who already used Simple mode has not been told yet what moved in it. */
  simpleNews: boolean;
}

export const useUpdates = create<Updates>(() => ({
  status: { state: 'idle' },
  dismissed: false,
  updatedTo: null,
  simpleNews: false,
}));

/**
 * The one card the corner of the window shows: a version to install or download, else what moved in Simple mode (only
 * while the mode is on), else what the app was updated to. A card that has to wait comes when the one before it is gone.
 */
export function cornerCard(s: Updates, simpleMode: boolean): 'version' | 'simple' | 'updated' | null {
  if (!s.dismissed && (s.status.state === 'ready' || s.status.state === 'available')) return 'version';
  if (s.simpleNews && simpleMode) return 'simple';
  return s.updatedTo ? 'updated' : null;
}

/** The card about Simple mode is answered: it does not come again, and no second card about the update follows it. */
export function closeSimpleNews(): void {
  setPrefs({ simpleSeen: SIMPLE_EDITION });
  useUpdates.setState({ simpleNews: false, updatedTo: null });
}

/** Listens to the main process; returns the unsubscribe function. */
export function initUpdates(): () => void {
  const off = api.onUpdateStatus((status) => useUpdates.setState({ status }));
  void api.updateStatus().then((status) => useUpdates.setState({ status }));
  // After an update, say once what changed (never in automated runs, where firstRun is false).
  void api.appInfo().then((info) => {
    const { seenVersion: seen, simpleMode, simpleSeen } = usePrefs.getState();
    if (info.firstRun && simpleMode && simpleSeen < SIMPLE_EDITION) useUpdates.setState({ simpleNews: true });
    if (seen && seen !== info.version && info.firstRun) useUpdates.setState({ updatedTo: info.version });
    if (seen !== info.version) setPrefs({ seenVersion: info.version });
  });
  const timer = setTimeout(() => {
    if (usePrefs.getState().autoUpdate) void api.checkForUpdates().catch(() => undefined);
  }, START_DELAY);
  return () => {
    off();
    clearTimeout(timer);
  };
}

/** Check asked for by the user: says what came of it. */
export async function checkUpdatesNow(): Promise<void> {
  useUpdates.setState({ dismissed: false });
  const s = await api.checkForUpdates().catch((e: unknown) => ({ state: 'error', message: String(e) }) as UpdateStatus);
  if (s.state === 'latest') toast(t('upd.latest'), 'success');
  else if (s.state === 'dev') toast(t('upd.dev'));
  else if (s.state === 'store') toast(t('upd.store'));
  else if (s.state === 'downloading') toast(t('upd.downloading', { v: s.version }));
  else if (s.state === 'error') toast(t('upd.failed', { err: s.message }), 'error');
}

export async function restartToUpdate(): Promise<void> {
  if (!(await confirmDiscard())) return;
  api.installUpdate();
}
