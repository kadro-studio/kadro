// Keyboard shortcuts and menu commands.
import { api } from './api';
import { SITE_URL, SOURCE_URL } from '../shared/brand';
import { findClip, projectDuration } from './core/project';
import { oneGroup } from './core/links';
import { player } from './engine/player';
import { setLang, t, useLang, type I18nKey } from './i18n';
import { en } from './i18n/en';
import {
  addMarker,
  allLocked,
  copySelection,
  detachAudio,
  linkClips,
  unlinkClips,
  splitAllTracks,
  toggleMuteSelection,
  cutSelection,
  deleteSelection,
  duplicateSelection,
  clearMarks,
  editPoints,
  freezeFrame,
  setMark,
  newProject,
  nudgeSelection,
  reverseClip,
  openDialog,
  openProjectFile,
  pasteFromClipboard,
  prepareDetach,
  saveProject,
  selectAll,
  splitAtPlayhead,
  zoomBy,
  zoomToFit,
} from './store/actions';
import { redo, select, toast, undo, useEditor } from './store/editor';
import { importViaDialog } from './store/media';
import { usePrompt } from './store/prompt';
import { closePalette, openPalette, usePalette } from './store/palette';
import { seamlessLoop } from './store/loop';
import { toggleWeakPc, useWeakPc } from './store/weakpc';
import { cycleSafeZone, isVertical916, pickSafeZone, useSafeZones, zoneName, ZONES, type ZoneChoice } from './store/safezones';
import { setPrefs, usePrefs } from './store/prefs';
import { commandFor, comboFromEvent, shortcutLabel } from './keymap';
import { exportSrt } from './ai/tasks';
import { importSubtitles } from './store/tools';
import { checkUpdatesNow } from './store/updates';
import { startTour, useTour } from './components/Onboarding';
import { HEADER_W } from './components/timeline/parts';
import type { MenuEntry } from './ui/ContextMenu';

export async function saveSnapshot(): Promise<void> {
  player.pause();
  const blob = await player.snapshot();
  if (!blob) return;
  const s = useEditor.getState();
  const base = (s.project.name || 'frame').replace(/[\\/:*?"<>|]/g, '_');
  const path = await api.saveFileDialog(`${base}-${Math.round(s.playhead * 1000)}.png`, [{ name: 'PNG', extensions: ['png'] }]);
  if (!path) return;
  await api.writeBinary(path, new Uint8Array(await blob.arrayBuffer()));
  toast(t('toast.snapshotSaved'), 'success');
}

function jumpEditPoint(dir: 1 | -1): void {
  const s = useEditor.getState();
  const pts = editPoints();
  const eps = 0.5 / s.project.settings.fps;
  const target = dir > 0 ? pts.find((p) => p > s.playhead + eps) : [...pts].reverse().find((p) => p < s.playhead - eps);
  if (target !== undefined) {
    player.pause();
    player.seek(target);
  }
}

/** Shows the whole project in the timeline: from its beginning, in the width that the column of track headers leaves. */
function fitTimeline(): void {
  const el = document.querySelector('.tl-scroll');
  if (el) el.scrollLeft = 0;
  zoomToFit((el?.clientWidth ?? 1000) - HEADER_W);
}

/**
 * Switches snapping or linking. In Simple mode the timeline shows no button for either, so a short message says what
 * changed (their keys are easy to press by accident). It points to the ⋯ menu, unless the user took the entry out of it.
 * It takes the place of an earlier message about the same switch, which is no longer true.
 */
function toggleTimeline(what: 'snapping' | 'linking'): void {
  const on = !useEditor.getState()[what];
  useEditor.setState({ [what]: on });
  const { simpleMode, hiddenToolbar } = usePrefs.getState();
  if (!simpleMode) return;
  const snap = what === 'snapping';
  const said = [t(snap ? 'simple.snapOn' : 'simple.linkOn'), t(snap ? 'simple.snapOff' : 'simple.linkOff'), `${t(snap ? 'tl.snap' : 'tl.linking')}: ${t('zones.stateOff')}`];
  useEditor.setState((s) => ({ toasts: s.toasts.filter((x) => !said.includes(x.text)) }));
  toast(said[on ? 0 : hiddenToolbar.includes(snap ? 'snap' : 'link') ? 2 : 1]);
}

/** The last command was stopped by a locked track: the repeats of its key, while it is held down, do not say so again. */
let stoppedByLock = false;

/**
 * A command that changes the selected clips. When they are on locked tracks it only says so. A video selected with its
 * linked sound counts as the one clip that was clicked, which comes first (as in the clip's menu): without this the
 * command would go on with the unlocked sound alone. Of several clips, those on unlocked tracks are changed.
 */
const onSelection = (run: () => void) => (): void => {
  const { project, selection, linking } = useEditor.getState();
  stoppedByLock = allLocked(linking && oneGroup(project, selection) ? selection.slice(0, 1) : selection);
  if (!stoppedByLock) run();
};

/** What each keyboard command does (bindings live in keymap.ts). */
const RUN: Record<string, () => void> = {
  newProject: () => void newProject(),
  openProject: () => void openProjectFile(),
  save: () => void saveProject(),
  saveAs: () => void saveProject(true),
  import: () => void importViaDialog(),
  export: () => openDialog('export'),
  snapshot: () => void saveSnapshot(),
  projectSettings: () => openDialog('settings'),
  prefs: () => openDialog('prefs'),
  undo,
  redo,
  cut: onSelection(cutSelection),
  copy: copySelection,
  paste: () => void pasteFromClipboard(),
  pasteAttrs: onSelection(() => openDialog('paste-attrs')),
  duplicate: onSelection(duplicateSelection),
  selectAll,
  delete: onSelection(() => deleteSelection(false)),
  rippleDelete: onSelection(() => deleteSelection(true)),
  split: splitAtPlayhead,
  splitAll: () => splitAllTracks(),
  muteClips: onSelection(toggleMuteSelection),
  detachAudio: () => {
    const { project, selection } = useEditor.getState();
    const able = selection.filter((id) => prepareDetach(project, id));
    // Several locked clips are answered with one message; beside clips that can be changed they are passed over.
    if (allLocked(able)) return;
    for (const id of able) if (!findClip(project, id)?.track.locked) detachAudio(id);
  },
  escape: () => {
    const s = useEditor.getState();
    if (s.tool !== 'select') useEditor.setState({ tool: 'select' });
    else select([]);
  },
  playPause: () => player.toggle(),
  play: () => player.play(),
  loop: toggleLoop,
  frameBack: () => player.stepFrames(-1),
  frameForward: () => player.stepFrames(1),
  secondBack: () => seekBy(-1),
  secondForward: () => seekBy(1),
  prevEdit: () => jumpEditPoint(-1),
  nextEdit: () => jumpEditPoint(1),
  goStart: () => seekTo(0),
  goEnd: () => seekTo(projectDuration(useEditor.getState().project)),
  nudgeLeft: onSelection(() => nudgeSelection(-1)),
  nudgeRight: onSelection(() => nudgeSelection(1)),
  nudgeLeft10: onSelection(() => nudgeSelection(-10)),
  nudgeRight10: onSelection(() => nudgeSelection(10)),
  marker: () => addMarker(),
  markIn: () => setMark('in'),
  markOut: () => setMark('out'),
  clearMarks,
  snapping: () => toggleTimeline('snapping'),
  linking: () => toggleTimeline('linking'),
  linkClips: () => linkClips(useEditor.getState().selection),
  unlinkClips: onSelection(() => unlinkClips(useEditor.getState().selection)),
  zoomIn: () => zoomBy(1.4),
  zoomOut: () => zoomBy(1 / 1.4),
  zoomFit: fitTimeline,
  freeze: () => void freezeFrame(),
  reverse: () => {
    // A click on a video with sound selects the picture with its sound (one linked group, linking on):
    // the clicked clip comes first and is reversed as its own menu does it, its partners with it.
    // With linking off reverseClip leaves the partners alone, so two clips selected
    // then stay a selection of two, which Reverse does not take.
    const s = useEditor.getState();
    const sel = s.selection;
    if (sel.length === 1 || (s.linking && oneGroup(s.project, sel))) void reverseClip(sel[0]);
  },
  seamlessLoop: () => void seamlessLoop(),
  toggleScopes: () => setPrefs({ showScopes: !usePrefs.getState().showScopes }),
  palette: () => {
    // Not over the recovery window or the guided tour: each takes keys of its own, and the palette would cover it.
    if (useEditor.getState().recovery || useTour.getState().step !== null) return;
    openPalette();
  },
  weakPc: () => {
    toggleWeakPc();
    const w = useWeakPc.getState();
    // 'weak.on' names the balanced export mode, which is true only when the switch itself set it (saved.mode).
    toast(t(!w.on ? 'weak.off' : w.saved.mode ? 'weak.on' : 'weak.onKeep'), 'success');
  },
  safeZones: () => zonesToast(cycleSafeZone()),
  safeZonesTikTok: () => zonesToast(pickSafeZone('tiktok')),
  safeZonesReels: () => zonesToast(pickSafeZone('reels')),
  safeZonesShorts: () => zonesToast(pickSafeZone('shorts')),
  toolSelect: () => useEditor.setState({ tool: 'select' }),
  toolForward: () => useEditor.setState({ tool: 'forward' }),
  toolRipple: () => useEditor.setState({ tool: 'ripple' }),
  toolRoll: () => useEditor.setState({ tool: 'roll' }),
  toolSlip: () => useEditor.setState({ tool: 'slip' }),
  toolSlide: () => useEditor.setState({ tool: 'slide' }),
  toolRazor: () => useEditor.setState({ tool: 'razor' }),
};

/** Says what the safe-zones command did; on a project that is not 9:16 it says once that nothing is drawn. */
function zonesToast(c: ZoneChoice): void {
  if (c === 'off') return void toast(t('zones.off'));
  const st = useEditor.getState().project.settings;
  if (!isVertical916(st.width, st.height)) return void toast(t('zones.notVertical'));
  // An approximate zone says so in its own text, which takes the plain platform name.
  if (ZONES[c].approx) toast(t('zones.onApprox', { name: t(`zones.${c}` as const) }));
  else toast(t('zones.on', { name: zoneName(c, t) }));
}

export function runCommand(id: string): void {
  RUN[id]?.();
}

/** The state a toggle command is in, as text for the palette row; '' for commands that are not toggles. */
export function commandState(id: string): string {
  if (id === 'weakPc') return t(useWeakPc.getState().on ? 'weak.stateOn' : 'weak.stateOff');
  if (id === 'safeZones') {
    const p = useSafeZones.getState().platform;
    return p === 'off' ? t('zones.stateOff') : zoneName(p, t);
  }
  const direct = { safeZonesTikTok: 'tiktok', safeZonesReels: 'reels', safeZonesShorts: 'shorts' }[id];
  if (direct) return t(useSafeZones.getState().platform === direct ? 'zones.stateOn' : 'zones.stateOff');
  return '';
}

/** Whether a command can do something right now: the same conditions the menus use for `disabled`. */
export function commandAvailable(id: string): boolean {
  const s = useEditor.getState();
  const n = s.selection.length;
  switch (id) {
    case 'undo':
      return s.past.length > 0;
    case 'redo':
      return s.future.length > 0;
    case 'cut':
    case 'copy':
    case 'duplicate':
    case 'delete':
    case 'rippleDelete':
    case 'muteClips':
    case 'detachAudio':
    case 'unlinkClips':
    case 'nudgeLeft':
    case 'nudgeRight':
    case 'nudgeLeft10':
    case 'nudgeRight10':
      return n > 0;
    case 'reverse':
      // What RUN.reverse takes: one clip, or one linked group while linking is on.
      return n === 1 || (s.linking && oneGroup(s.project, s.selection));
    case 'pasteAttrs':
      return !!s.clipboard && n > 0;
    case 'linkClips':
      return n >= 2;
    case 'seamlessLoop':
      return projectDuration(s.project) > 0;
    default:
      return !!RUN[id];
  }
}

function seekTo(t: number): void {
  player.pause();
  player.seek(t);
}

function seekBy(dt: number): void {
  seekTo(useEditor.getState().playhead + dt);
}

export function toggleLoop(): void {
  const loop = !usePrefs.getState().loopPlayback;
  setPrefs({ loopPlayback: loop });
  toast(t(loop ? 'toast.loopOn' : 'toast.loopOff'));
}

export function handleKeyDown(e: KeyboardEvent): void {
  const target = e.target as HTMLElement | null;
  if (usePalette.getState().open) {
    // The palette's field handles its own keys (CommandPalette.tsx). A key from anywhere else, once the field has
    // lost the focus, must not act on the timeline behind the palette: Esc and the palette's own shortcut close
    // it, and any other key only gives the focus back to the field.
    if (target?.closest('.cp-input')) return;
    const combo = comboFromEvent(e);
    if (e.key === 'Escape' || (combo && commandFor(combo) === 'palette')) {
      e.preventDefault();
      closePalette();
    } else document.querySelector<HTMLElement>('.cp-input')?.focus();
    return;
  }
  if (target?.closest('input:not([type=range]):not([type=checkbox]), textarea, select, [contenteditable=true]')) return;
  // A tool window or a question (store/prompt.ts) is open: the timeline waits until it is answered.
  if (useEditor.getState().dialog || usePrompt.getState().current) return;
  const combo = comboFromEvent(e);
  const id = combo ? commandFor(combo) : null;
  if (!id || !RUN[id]) return;
  e.preventDefault();
  // Held down, the key of a switch acts once: its repeats would flip it back and forth.
  if (e.repeat && (stoppedByLock || id === 'snapping' || id === 'linking')) return;
  stoppedByLock = false;
  RUN[id]();
}

/** How the command palette lists a menu entry that is not one of the keyboard commands (keymap.ts). */
interface PaletteItem {
  id: string;
  label: string;
  /** Searched in as well as the label, never shown. */
  names: string;
}

/** An entry of a title-bar menu. One that no keyboard command stands for has `palette`: without it the palette cannot find it. */
export type MenuItem = MenuEntry & { palette?: PaletteItem };

export interface MenuDef {
  id: string;
  label: string;
  items: () => MenuItem[];
}

/** Menu label of a command's first binding. */
const sc = (id: string): string | undefined => shortcutLabel(id) || undefined;

/** The label of an entry that opens a window which asks something first. Some texts end in the dots themselves. */
const dots = (label: string): string => (label.endsWith('…') ? label : `${label}…`);

/** The label of a menu entry that is no keyboard command, with its row in the command palette. */
function own(text: I18nKey, label = t(text)): { label: string; palette: PaletteItem } {
  return { label, palette: { id: text, label, names: en[text] } };
}

/** An interface language in the View menu. Its row is found by the word "language" in each of the three languages. */
function langItem(lang: 'uk' | 'ru' | 'en', label: string, name: string): MenuItem {
  return {
    label,
    palette: { id: `lang.${lang}`, label: `${t('menu.language')}: ${label}`, names: `Мова Язык Language ${name}` },
    checked: useLang.getState().lang === lang,
    onClick: () => setLang(lang),
  };
}

/** The grey file name beside a recent project; none when it only repeats the project's name. */
function recentFile(name: string, path: string): string | undefined {
  const file = path.split(/[\\/]/).pop() ?? '';
  return file.replace(/\.[^.]*$/, '').toLowerCase() === name.toLowerCase() ? undefined : file;
}

export function menus(): MenuDef[] {
  const s = useEditor.getState();
  const hasSel = s.selection.length > 0;
  return [
    {
      id: 'file',
      label: t('menu.file'),
      items: () => {
        const recent = usePrefs.getState().recent.slice(0, 6);
        const recentItems: MenuItem[] = recent.length
          ? [
              { separator: true },
              { label: t('menu.recent'), onClick: () => undefined, disabled: true },
              ...recent.map((r) => ({ label: `   ${r.name}`, shortcut: recentFile(r.name, r.path), onClick: () => void openProjectFile(r.path) })),
            ]
          : [];
        return [
          { label: dots(t('menu.new')), shortcut: sc('newProject'), onClick: newProject },
          { label: t('menu.open'), shortcut: sc('openProject'), onClick: () => void openProjectFile() },
          { label: t('menu.save'), shortcut: sc('save'), onClick: () => void saveProject() },
          { label: t('menu.saveAs'), shortcut: sc('saveAs'), onClick: () => void saveProject(true) },
          { ...own('tpl.title', dots(t('tpl.title'))), onClick: () => openDialog('templates') },
          ...recentItems,
          { separator: true },
          { label: t('menu.import'), shortcut: sc('import'), onClick: () => void importViaDialog() },
          { ...own('subs.import', dots(t('subs.import'))), onClick: () => void importSubtitles() },
          { ...own('credits.title', dots(t('credits.title'))), onClick: () => openDialog('credits') },
          { label: t('menu.export'), shortcut: sc('export'), onClick: () => openDialog('export') },
          { label: t('menu.snapshot'), shortcut: sc('snapshot'), onClick: () => void saveSnapshot() },
          { separator: true },
          { label: t('menu.projectSettings'), shortcut: sc('projectSettings'), onClick: () => openDialog('settings') },
          { label: t('menu.prefs'), shortcut: sc('prefs'), onClick: () => openDialog('prefs') },
        ];
      },
    },
    {
      id: 'edit',
      label: t('menu.edit'),
      items: () => [
        { label: t('menu.undo'), shortcut: sc('undo'), onClick: undo, disabled: s.past.length === 0 },
        { label: t('menu.redo'), shortcut: sc('redo'), onClick: redo, disabled: s.future.length === 0 },
        { separator: true },
        { label: t('menu.cut'), shortcut: sc('cut'), onClick: () => runCommand('cut'), disabled: !hasSel },
        { label: t('menu.copy'), shortcut: sc('copy'), onClick: copySelection, disabled: !hasSel },
        { label: t('menu.paste'), shortcut: sc('paste'), onClick: () => void pasteFromClipboard() },
        { label: t('menu.duplicate'), shortcut: sc('duplicate'), onClick: () => runCommand('duplicate'), disabled: !hasSel },
        { label: t('menu.delete'), shortcut: sc('delete'), onClick: () => runCommand('delete'), disabled: !hasSel },
        { label: t('menu.rippleDelete'), shortcut: sc('rippleDelete'), onClick: () => runCommand('rippleDelete'), disabled: !hasSel },
        { separator: true },
        { label: t('menu.split'), shortcut: sc('split'), onClick: splitAtPlayhead },
        { label: t('cmd.splitAll'), shortcut: sc('splitAll'), onClick: () => splitAllTracks() },
        { label: t('menu.selectAll'), shortcut: sc('selectAll'), onClick: selectAll },
        { label: t('menu.addMarker'), shortcut: sc('marker'), onClick: () => addMarker() },
        { label: t('menu.markIn'), shortcut: sc('markIn'), onClick: () => setMark('in') },
        { label: t('menu.markOut'), shortcut: sc('markOut'), onClick: () => setMark('out') },
        { label: t('menu.clearMarks'), shortcut: sc('clearMarks'), onClick: clearMarks },
        { label: dots(t('loop.cmd')), shortcut: sc('seamlessLoop'), onClick: () => runCommand('seamlessLoop'), disabled: !commandAvailable('seamlessLoop') },
        { separator: true },
        { label: dots(t('menu.pasteAttrs')), shortcut: sc('pasteAttrs'), onClick: () => runCommand('pasteAttrs'), disabled: !s.clipboard || !hasSel },
        { label: t('link.link'), shortcut: sc('linkClips'), onClick: () => linkClips(s.selection), disabled: s.selection.length < 2 },
        { label: t('link.unlink'), shortcut: sc('unlinkClips'), onClick: () => runCommand('unlinkClips'), disabled: !hasSel },
        { label: t('tl.linking'), shortcut: sc('linking'), checked: s.linking, onClick: () => runCommand('linking') },
      ],
    },
    {
      id: 'view',
      label: t('menu.view'),
      items: () => [
        { label: t('menu.zoomIn'), shortcut: sc('zoomIn'), onClick: () => zoomBy(1.4) },
        { label: t('menu.zoomOut'), shortcut: sc('zoomOut'), onClick: () => zoomBy(1 / 1.4) },
        { label: t('menu.zoomFit'), shortcut: sc('zoomFit'), onClick: () => runCommand('zoomFit') },
        { label: t('cmd.loop'), shortcut: sc('loop'), checked: usePrefs.getState().loopPlayback, onClick: toggleLoop },
        { label: t('cmd.toggleScopes'), shortcut: sc('toggleScopes'), checked: usePrefs.getState().showScopes, onClick: () => runCommand('toggleScopes') },
        { separator: true },
        // Each platform shows its zones, or hides them when they are the ones shown.
        ...([['tiktok', 'safeZonesTikTok', 'zones.cmdTikTok'], ['reels', 'safeZonesReels', 'zones.cmdReels'], ['shorts', 'safeZonesShorts', 'zones.cmdShorts']] as const).map(
          ([platform, id, label]) => ({ label: t(label), shortcut: sc(id), checked: useSafeZones.getState().platform === platform, onClick: () => runCommand(id), disabled: !commandAvailable(id) }),
        ),
        { label: t('zones.cmd'), shortcut: sc('safeZones'), onClick: () => runCommand('safeZones'), disabled: !commandAvailable('safeZones') },
        { separator: true },
        langItem('uk', 'Українська', 'Ukrainian'),
        langItem('ru', 'Русский', 'Russian'),
        langItem('en', 'English', 'English'),
        // Not in Simple mode, where it could only be opened by mistake; F12 works in both (the main process handles it).
        ...(usePrefs.getState().simpleMode ? [] : [{ separator: true as const }, { ...own('menu.devtools'), shortcut: 'F12', onClick: () => api.toggleDevTools() }]),
      ],
    },
    {
      id: 'ai',
      label: t('menu.ai'),
      items: () => [
        { ...own('ai.subsTitle', dots(t('ai.subsTitle'))), onClick: () => openDialog('ai-subs') },
        { ...own('ai.bgTitle', dots(t('ai.bgTitle'))), onClick: () => openDialog('ai-bg'), disabled: !hasSel },
        { ...own('ai.heroTitle', dots(t('ai.heroTitle'))), onClick: () => openDialog('ai-hero') },
        { separator: true },
        {
          ...own('ai.exportSrt'),
          onClick: () => void exportSrt().then((r) => r === 'empty' && toast(t('ai.noSubs'))),
        },
      ],
    },
    {
      id: 'help',
      label: t('menu.help'),
      items: () => [
        { ...own('tour.menu'), onClick: () => startTour() },
        { ...own('simple.label'), checked: usePrefs.getState().simpleMode, onClick: () => setPrefs({ simpleMode: !usePrefs.getState().simpleMode }) },
        // The palette stays reachable when its key went to another command or was removed.
        { label: t('cmd.palette'), shortcut: sc('palette'), onClick: () => runCommand('palette') },
        { ...own('menu.shortcuts'), onClick: () => openDialog('shortcuts') },
        { separator: true },
        { ...own('menu.website'), onClick: () => window.open(SITE_URL) },
        // The pages open in the interface language.
        { ...own('menu.forum'), onClick: () => window.open(`${SITE_URL}forum/?lang=${useLang.getState().lang}`) },
        { ...own('menu.feedback'), onClick: () => window.open(`${SITE_URL}contact/?lang=${useLang.getState().lang}`) },
        { ...own('menu.support'), onClick: () => window.open(`${SITE_URL}#support`) },
        { ...own('upd.check'), onClick: () => void checkUpdatesNow() },
        { ...own('menu.reportBug'), onClick: () => window.open(`${SOURCE_URL}/issues`) },
        { separator: true },
        { ...own('menu.about'), onClick: () => openDialog('about') },
      ],
    },
  ];
}
