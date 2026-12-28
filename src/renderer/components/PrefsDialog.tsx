import { resetTips } from './Hints';
import { useEffect, useState } from 'react';
import { create } from 'zustand';
import type { EncoderChoice, HwEncoder, LoadPriority, StorageInfo, StorageKind } from '../../shared/api';
import { api } from '../api';
import { setRuntime, toast, useEditor } from '../store/editor';
import { analyzeMedia } from '../store/media';
import { askText, confirmAction } from '../store/prompt';
import { openAccount, refreshAccount, signIn, signOut, useWorkshop } from '../store/workshop';
import { themePreview } from '../workshop/items';
import { uid } from '../core/project';
import { setLang, useLang, useT, type I18nKey, type Params } from '../i18n';
import { setKeepAwake, setPerfMode, setPerfOption, setPrefs, setTheme, usePrefs } from '../store/prefs';
import { setWeakPc, useWeakPc } from '../store/weakpc';
import { cpuThreads, HW_ENCODER_NAMES, JOB_CHOICES, PACE_CHOICES, PERF_MODE_IDS, perfValues, setCpuThreads, threadChoices } from '../store/perf';
import { ACCENTS, SURFACES, type Corners } from '../store/theme';
import { Modal } from './Modal';
import { openDialog } from '../store/actions';
import { exportPresetsFile, importPresetsFile, usePresets } from '../store/presets';
import { addUserFonts, removeUserFont, useUserFonts } from '../store/userFonts';
import { checkUpdatesNow } from '../store/updates';
import { startTour } from './Onboarding';
import { Icon } from '../ui/Icon';

type Tab = 'general' | 'appearance' | 'interface' | 'mine' | 'performance' | 'library' | 'storage';
const TABS: { id: Tab; label: I18nKey }[] = [
  { id: 'general', label: 'prefs.tab.general' },
  { id: 'appearance', label: 'prefs.tab.appearance' },
  { id: 'interface', label: 'prefs.tab.interface' },
  { id: 'mine', label: 'prefs.tab.mine' },
  { id: 'performance', label: 'prefs.tab.performance' },
  { id: 'library', label: 'prefs.tab.library' },
  { id: 'storage', label: 'prefs.tab.storage' },
];

const SCALES = [0.8, 0.9, 1, 1.1, 1.2, 1.3];
const CORNERS: Corners[] = ['sharp', 'normal', 'round'];

export function PrefsDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const [tab, setTab] = useState<Tab>('general');
  return (
    <Modal title={t('prefs.title')} onClose={onClose} width={720} footer={<button className="btn primary" onClick={onClose}>{t('common.ok')}</button>}>
      <div className="prefs">
        <nav className="prefs-nav">
          {TABS.map((x) => (
            <button key={x.id} className={`prefs-tab ${tab === x.id ? 'active' : ''}`} onClick={() => setTab(x.id)}>
              {t(x.label)}
            </button>
          ))}
        </nav>
        {/* The key: each page opens at its top, wherever the one before it was scrolled to. */}
        <div key={tab} className="prefs-page">
          {tab === 'general' && <GeneralPage />}
          {tab === 'appearance' && <AppearancePage />}
          {tab === 'interface' && <InterfacePage />}
          {tab === 'mine' && <MinePage />}
          {tab === 'performance' && <PerformancePage />}
          {tab === 'library' && <LibraryPage />}
          {tab === 'storage' && <StoragePage />}
        </div>
      </div>
    </Modal>
  );
}

function GeneralPage() {
  const t = useT();
  const lang = useLang((s) => s.lang);
  const autosave = usePrefs((p) => p.autosaveMinutes);
  const still = usePrefs((p) => p.stillDuration);
  const follow = usePrefs((p) => p.followPlayhead);
  const splitAudio = usePrefs((p) => p.splitAudio);
  const autoUpdate = usePrefs((p) => p.autoUpdate);
  // A copy from Steam is updated by Steam: no switch or check of its own.
  const [store, setStore] = useState<string | null>(null);
  useEffect(() => {
    void api.appInfo().then((i) => setStore(i.store));
  }, []);
  return (
    <>
      <div className="field">
        <label className="field-label">{t('menu.language')}</label>
        <select className="select" value={lang} onChange={(e) => setLang(e.target.value as typeof lang)}>
          <option value="uk">Українська</option>
          <option value="ru">Русский</option>
          <option value="en">English</option>
        </select>
      </div>
      <div className="field">
        <label className="field-label">{t('prefs.autosave')}</label>
        <select className="select" value={autosave} onChange={(e) => setPrefs({ autosaveMinutes: Number(e.target.value) })}>
          <option value={0}>{t('prefs.off')}</option>
          {[1, 2, 5, 10].map((m) => (
            <option key={m} value={m}>
              {t('prefs.everyMinutes', { n: m })}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label className="field-label">{t('prefs.stillDuration')}</label>
        <select className="select" value={still} onChange={(e) => setPrefs({ stillDuration: Number(e.target.value) })}>
          {[2, 3, 5, 7, 10, 15].map((s) => (
            <option key={s} value={s}>
              {t('prefs.seconds', { n: s })}
            </option>
          ))}
        </select>
      </div>
      <label className="field toggle-field">
        <span className="field-label">{t('prefs.splitAudio')}</span>
        <input type="checkbox" className="switch" checked={splitAudio} onChange={(e) => setPrefs({ splitAudio: e.target.checked })} />
      </label>
      <span className="panel-hint" style={{ margin: 0 }}>
        {t('prefs.splitAudioHint')}
      </span>
      <label className="field toggle-field">
        <span className="field-label">{t('prefs.followPlayhead')}</span>
        <input type="checkbox" className="switch" checked={follow} onChange={(e) => setPrefs({ followPlayhead: e.target.checked })} />
      </label>
      {store ? (
        <span className="panel-hint" style={{ margin: 0 }}>
          {t('prefs.updatesStore')}
        </span>
      ) : (
        <>
          <label className="field toggle-field">
            <span className="field-label">{t('prefs.autoUpdate')}</span>
            <input type="checkbox" className="switch" checked={autoUpdate} onChange={(e) => setPrefs({ autoUpdate: e.target.checked })} />
          </label>
          <span className="panel-hint" style={{ margin: 0 }}>
            {t('prefs.autoUpdateHint')}{' '}
            <button className="link-btn" onClick={() => void checkUpdatesNow()}>
              {t('upd.checkNow')}
            </button>
          </span>
        </>
      )}
    </>
  );
}

/** The user's own things: presets, fonts and keyboard shortcuts. */
/** Workshop account: browser sign-in, or a login and application password typed in. */
function WorkshopAccountSection() {
  const t = useT();
  const account = useWorkshop((s) => s.account);
  const [manual, setManual] = useState(false);
  const [user, setUser] = useState('');
  const [password, setPassword] = useState('');
  const saveManual = async () => {
    await api.workshopSaveLogin(user.trim(), password.trim());
    setPassword('');
    // What the site said about this login (the store shows only the latest request's answer).
    const a = await refreshAccount();
    if (a?.valid) {
      setManual(false);
      toast(t('ws.signedIn'), 'success');
    } else {
      // A login the workshop refused is not kept; the form stays open for a correction.
      if (a?.valid === false) signOut();
      toast(t('ws.signInFailed'), 'error');
    }
  };
  return (
    <>
      <div className="mods-section-title">{t('tab.workshop')}</div>
      <p className="panel-hint" style={{ margin: 0 }}>
        {account ? (account.valid ? t('ws.signedInAs', { name: account.name }) : t('prefs.ws.invalid', { name: account.name })) : t('prefs.ws.signedOut')}
      </p>
      <div className="row" style={{ gap: 8 }}>
        {account ? (
          <>
            {/* The saved login no longer works: signing in again replaces it. */}
            {account.valid === false && (
              <button className="btn primary" onClick={signIn}>
                <Icon name="globe" size={16} />
                {t('prefs.ws.signInBrowser')}
              </button>
            )}
            <button className="btn" onClick={openAccount}>
              <Icon name="globe" size={16} />
              {t('ws.myAccount')}
            </button>
            <button className="btn" onClick={signOut}>
              {t('prefs.ws.signOut')}
            </button>
          </>
        ) : (
          <button className="btn primary" onClick={signIn}>
            <Icon name="globe" size={16} />
            {t('prefs.ws.signInBrowser')}
          </button>
        )}
        {!account && (
          <button className="btn" onClick={() => setManual(!manual)}>
            {t('prefs.ws.manual')}
          </button>
        )}
      </div>
      {manual && !account && (
        <div className="grid-2">
          <div className="field">
            <label className="field-label">{t('prefs.ws.login')}</label>
            <input className="text-input" autoComplete="off" spellCheck={false} value={user} onChange={(e) => setUser(e.target.value)} />
          </div>
          <div className="field">
            <label className="field-label">{t('prefs.ws.appPassword')}</label>
            <input className="text-input" type="password" autoComplete="off" spellCheck={false} value={password} onChange={(e) => setPassword(e.target.value)} />
          </div>
          <p className="panel-hint" style={{ margin: 0, gridColumn: '1 / -1' }}>
            {t('prefs.ws.manualHint')}
          </p>
          <div style={{ gridColumn: '1 / -1' }}>
            <button className="btn primary" disabled={!user.trim() || !password.trim()} onClick={() => void saveManual()}>
              {t('ws.signIn')}
            </button>
          </div>
        </div>
      )}
    </>
  );
}

function MinePage() {
  const t = useT();
  const presets = usePresets((p) => p);
  const fonts = useUserFonts((s) => s.fonts);
  const customKeys = usePrefs((p) => Object.keys(p.keymap).length);
  return (
    <>
      <WorkshopAccountSection />
      <div className="mods-section-title">{t('prefs.mine.presets')}</div>
      <p className="panel-hint" style={{ margin: 0 }}>
        {t('prefs.mine.presetsCount', { text: presets.text.length, looks: presets.looks.length, exports: presets.exports.length })}
      </p>
      <div className="row" style={{ gap: 8 }}>
        <button className="btn" onClick={() => void exportPresetsFile()}>
          <Icon name="export" size={16} />
          {t('prefs.mine.exportPresets')}
        </button>
        <button className="btn" onClick={() => void importPresetsFile()}>
          <Icon name="import" size={16} />
          {t('prefs.mine.importPresets')}
        </button>
      </div>
      <div className="mods-section-title">{t('prefs.mine.fonts')}</div>
      {fonts.length === 0 && <p className="panel-hint" style={{ margin: 0 }}>{t('prefs.mine.noFonts')}</p>}
      {fonts.map((f) => (
        <div key={f.family} className="storage-row">
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="storage-title" style={{ fontFamily: `"${f.family}"`, fontSize: 18 }}>{f.family}</div>
            <div className="panel-hint" style={{ margin: 0 }}>{f.files.join(', ')}</div>
          </div>
          <button className="btn small danger" onClick={() => void removeUserFont(f.family)}>
            {t('common.delete')}
          </button>
        </div>
      ))}
      <div className="row" style={{ gap: 8 }}>
        <button className="btn" onClick={() => void addUserFonts()}>
          <Icon name="plus" size={16} />
          {t('fonts.add')}
        </button>
        <button className="btn" onClick={() => api.openFontsFolder()}>
          <Icon name="folder" size={16} />
          {t('fonts.folder')}
        </button>
      </div>
      <div className="mods-section-title">{t('shortcuts.title')}</div>
      <p className="panel-hint" style={{ margin: 0 }}>{customKeys ? t('prefs.mine.keysCustom', { n: customKeys }) : t('prefs.mine.keysDefault')}</p>
      <div className="row">
        <button className="btn" onClick={() => openDialog('shortcuts')}>
          <Icon name="keyboard" size={16} />
          {t('prefs.mine.editKeys')}
        </button>
      </div>
    </>
  );
}

type Translate = (key: I18nKey, params?: Params) => string;

/**
 * A size on disk in the interface language: "3.2 MB", in Ukrainian «3,2 МБ». The digits are the
 * same in every language; the units and the decimal mark are the language's (the same words as
 * formatBytes uses for the other sizes in the app).
 */
function formatSize(bytes: number, t: Translate): string {
  const num = (x: string) => x.replace('.', t('storage.decimalMark'));
  if (bytes < 1024 ** 2) return t('storage.kb', { n: Math.round(bytes / 1024) });
  if (bytes < 1024 ** 3) return t('storage.mb', { n: num((bytes / 1024 ** 2).toFixed(1)) });
  return t('storage.gb', { n: num((bytes / 1024 ** 3).toFixed(2)) });
}

interface StorageRow {
  kind: StorageKind;
  label: I18nKey;
  hint: I18nKey;
  /** What the confirmation says instead of the plain "deleted from disk". */
  warn?: I18nKey;
}

const STORAGE_ROWS: StorageRow[] = [
  { kind: 'cache', label: 'storage.cache', hint: 'storage.cacheHint' },
  { kind: 'processed', label: 'storage.processed', hint: 'storage.processedHint', warn: 'storage.clearProcessedText' },
  { kind: 'library', label: 'storage.library', hint: 'storage.libraryHint' },
  { kind: 'models', label: 'storage.models', hint: 'storage.modelsHint' },
];

/**
 * The sizes last read and the row being cleared. They live outside the page: a page opened again
 * while a clear runs (another tab and back, or Preferences closed and opened again) shows the clear
 * in progress, keeps every Clear off, and gets the sizes read after it.
 */
const useStorage = create<{ info: StorageInfo | null; clearing: StorageKind | null }>(() => ({ info: null, clearing: null }));
// The sizes are read several times around a clear: only the latest reading is shown.
let sizeReads = 0;
function readSizes(): void {
  const n = ++sizeReads;
  void api.storageInfo().then((info) => {
    if (n === sizeReads) useStorage.setState({ info });
  });
}

/** Asks, then clears one row; after a cache or processed clear the open project's media are checked again. */
async function clearRow(row: StorageRow, t: Translate): Promise<void> {
  const ok = await confirmAction({ title: t('storage.clearTitle', { name: t(row.label) }), message: t(row.warn ?? 'storage.clearText'), confirm: t('storage.clear'), cancel: t('common.cancel'), danger: true });
  if (!ok) return;
  // Proxies are in the media cache: before their files are deleted, the preview lets go of them
  // (it plays the original until a new proxy is made, and then reloads it).
  if (row.kind === 'cache') {
    const { project, runtime } = useEditor.getState();
    for (const m of project.media) if (runtime[m.id]?.proxyPath) setRuntime(m.id, { proxyPath: null });
  }
  useStorage.setState({ clearing: row.kind });
  try {
    await api.clearStorage(row.kind);
  } finally {
    useStorage.setState({ clearing: null });
    // Thumbnails, waveforms and proxies of the open project are made again (a media whose
    // processed copy is gone shows "File not found" in the Media panel). The sizes are read
    // now and once more when that is done.
    const checks = row.kind === 'cache' || row.kind === 'processed' ? useEditor.getState().project.media.map((m) => analyzeMedia(m)) : [];
    readSizes();
    if (checks.length) void Promise.allSettled(checks).then(readSizes);
  }
}

function StoragePage() {
  const t = useT();
  const info = useStorage((s) => s.info);
  // The row being cleared: no Clear can be pressed until it is done.
  const clearing = useStorage((s) => s.clearing);
  // Editing proxies are made in the background: the sizes are read again when the last one is done.
  const optimizing = useEditor((s) => s.project.media.some((m) => s.runtime[m.id]?.optimizing === true));
  useEffect(readSizes, [optimizing]);
  return (
    <>
      {STORAGE_ROWS.map((r) => (
        <div key={r.kind} className="storage-row">
          <div>
            <div className="storage-title">
              {t(r.label)} <span>{info ? formatSize(info[r.kind], t) : '…'}</span>
            </div>
            <div className="panel-hint" style={{ margin: 0 }}>
              {t(r.hint)}
            </div>
          </div>
          <button className="btn small danger" disabled={!info || info[r.kind] === 0 || clearing !== null} onClick={() => void clearRow(r, t)}>
            {t(clearing === r.kind ? 'storage.clearing' : 'storage.clear')}
          </button>
        </div>
      ))}
      {info && (
        <button className="btn" onClick={() => api.showItemInFolder(info.root)}>
          {t('storage.openFolder')}
        </button>
      )}
    </>
  );
}

function AppearancePage() {
  const t = useT();
  const theme = usePrefs((p) => p.theme);
  const custom = !ACCENTS.includes(theme.accent);
  return (
    <>
      <div className="field">
        <label className="field-label">{t('theme.surface')}</label>
        <div className="surface-grid">
          {SURFACES.map((s) => (
            <button key={s.id} className={`surface-card ${theme.surface === s.id ? 'active' : ''}`} onClick={() => setTheme({ surface: s.id })}>
              <span className="surface-preview" style={{ background: s.swatch[0] }}>
                <i style={{ background: s.swatch[1] }} />
                <i style={{ background: s.swatch[1] }} />
                <b style={{ background: theme.accent }} />
              </span>
              <span>{t(`theme.${s.id}` as I18nKey)}</span>
            </button>
          ))}
        </div>
      </div>
      <div className="field">
        <label className="field-label">{t('theme.accent')}</label>
        <div className="accent-row">
          {ACCENTS.map((c) => (
            <button
              key={c}
              className={`accent-dot ${theme.accent === c ? 'active' : ''}`}
              style={{ background: c }}
              title={c}
              onClick={() => setTheme({ accent: c })}
            />
          ))}
          <label className={`accent-dot custom ${custom ? 'active' : ''}`} title={t('theme.custom')} style={custom ? { background: theme.accent } : undefined}>
            <input type="color" value={theme.accent} onChange={(e) => setTheme({ accent: e.target.value })} />
          </label>
        </div>
      </div>
      <div className="grid-2">
        <div className="field">
          <label className="field-label">{t('theme.scale')}</label>
          <select className="select" value={theme.uiScale} onChange={(e) => setTheme({ uiScale: Number(e.target.value) })}>
            {SCALES.map((s) => (
              <option key={s} value={s}>
                {Math.round(s * 100)} %
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label className="field-label">{t('theme.corners')}</label>
          <div className="seg">
            {CORNERS.map((c) => (
              <button key={c} className={theme.corners === c ? 'active' : ''} onClick={() => setTheme({ corners: c })}>
                {t(`theme.corners.${c}` as I18nKey)}
              </button>
            ))}
          </div>
        </div>
      </div>
      <label className="field toggle-field">
        <span className="field-label">{t('theme.calm')}</span>
        <input type="checkbox" className="switch" checked={theme.calm} onChange={(e) => setTheme({ calm: e.target.checked })} />
      </label>
      <MyThemes />
    </>
  );
}

/** Saved and workshop themes: apply with a click. */
function MyThemes() {
  const t = useT();
  const themes = usePrefs((p) => p.myThemes);
  const current = usePrefs((p) => p.theme);
  const save = async () => {
    const name = await askText({ title: t('theme.saveTitle'), value: t('theme.defaultName', { n: themes.length + 1 }), ok: t('common.save'), cancel: t('common.cancel') });
    if (name?.trim()) setPrefs({ myThemes: [...themes, { id: uid(), name: name.trim(), theme: { ...current } }] });
  };
  return (
    <div className="field">
      <label className="field-label">{t('theme.mine')}</label>
      <div className="my-themes">
        {themes.map((x) => (
          <div key={x.id} className="my-theme" title={x.name}>
            <button className="my-theme-apply" onClick={() => setTheme(x.theme)}>
              <img src={themePreview(x.theme)} alt="" />
              <span>{x.name}</span>
            </button>
            <button className="my-theme-remove" title={t('common.delete')} onClick={() => setPrefs({ myThemes: themes.filter((y) => y.id !== x.id) })}>
              <Icon name="close" size={12} />
            </button>
          </div>
        ))}
        <button className="btn small" onClick={() => void save()}>
          <Icon name="plus" size={13} />
          {t('theme.saveCurrent')}
        </button>
      </div>
    </div>
  );
}

/** How the window is laid out and behaves: everything the user may want their own way. */
function InterfacePage() {
  const t = useT();
  const prefs = usePrefs();
  const toggle = (key: keyof typeof prefs, label: I18nKey, hint?: I18nKey) => (
    <>
      <label className="field toggle-field">
        <span className="field-label">{t(label)}</span>
        <input type="checkbox" className="switch" checked={!!prefs[key]} onChange={(e) => setPrefs({ [key]: e.target.checked })} />
      </label>
      {hint && (
        <span className="panel-hint" style={{ margin: '-4px 0 0' }}>
          {t(hint)}
        </span>
      )}
    </>
  );
  const reset = () => {
    resetTips();
    // Simple mode stays as it is: it is no part of the layout and has its own switch at the top of this page.
    setPrefs({ showHints: true, layoutMirror: false, hiddenToolbar: [], hiddenTabs: [], timelineWheel: 'scroll', clipThumbs: true, clipWaves: true, transitionDuration: 0.6 });
    window.dispatchEvent(new Event('kadro:resetLayout'));
    toast(t('ui.resetDone'), 'success');
  };
  return (
    <>
      {toggle('simpleMode', 'simple.label', 'ui.simpleHint')}
      {toggle('showHints', 'ui.hints', 'ui.hintsHint')}
      {toggle('layoutMirror', 'ui.mirror', 'ui.mirrorHint')}
      <div className="field">
        <label className="field-label">{t('ui.wheel')}</label>
        <select className="select" value={prefs.timelineWheel} onChange={(e) => setPrefs({ timelineWheel: e.target.value as typeof prefs.timelineWheel })}>
          <option value="scroll">{t('ui.wheel.scroll')}</option>
          <option value="time">{t('ui.wheel.time')}</option>
          <option value="zoom">{t('ui.wheel.zoom')}</option>
        </select>
      </div>
      {toggle('clipThumbs', 'ui.thumbs')}
      {toggle('clipWaves', 'ui.waves', 'ui.lightHint')}
      {toggle('openLastProject', 'ui.openLast')}
      <div className="field">
        <label className="field-label">{t('ui.transition')}</label>
        <select className="select" value={prefs.transitionDuration} onChange={(e) => setPrefs({ transitionDuration: Number(e.target.value) })}>
          {[0.2, 0.3, 0.5, 0.6, 0.8, 1, 1.5, 2].map((v) => (
            <option key={v} value={v}>
              {t('prefs.seconds', { n: v })}
            </option>
          ))}
        </select>
      </div>
      <span className="panel-hint" style={{ margin: 0 }}>
        {t('ui.customizeHint')}
      </span>
      <div className="grid-2">
        <button className="btn small" onClick={() => setPrefs({ hiddenToolbar: [] })} disabled={prefs.hiddenToolbar.length === 0}>
          {t('ui.showButtons')}
        </button>
        <button className="btn small" onClick={() => setPrefs({ hiddenTabs: [] })} disabled={prefs.hiddenTabs.length === 0}>
          {t('ui.showTabs')}
        </button>
        <button className="btn small" onClick={() => { openDialog(null); setTimeout(startTour, 200); }}>
          {t('tour.menu')}
        </button>
        <button className="btn small" onClick={reset}>
          {t('ui.reset')}
        </button>
      </div>
    </>
  );
}

function PerformancePage() {
  const t = useT();
  const prefs = usePrefs();
  const perf = prefs.perf;
  const weak = useWeakPc();
  const [open, setOpen] = useState(perf.mode === 'custom');
  const [hw, setHw] = useState<HwEncoder[]>([]);
  const [cpu, setCpu] = useState(cpuThreads());
  useEffect(() => {
    void api.hwEncoders().then(setHw).catch(() => undefined);
    void api
      .appInfo()
      .then((i) => {
        setCpuThreads(i.cpuThreads);
        setCpu(cpuThreads());
      })
      .catch(() => undefined);
  }, []);
  const v = perfValues(perf, cpu);
  const hint = (key: I18nKey) => (
    <span className="panel-hint" style={{ margin: '-4px 0 0' }}>
      {t(key)}
    </span>
  );
  const select = (label: I18nKey, value: number | string, options: [string | number, string][], set: (x: string) => void) => (
    <div className="field">
      <label className="field-label">{t(label)}</label>
      <select className="select" aria-label={t(label)} value={value} onChange={(e) => set(e.target.value)}>
        {options.map(([val, text]) => (
          <option key={val} value={val}>
            {text}
          </option>
        ))}
      </select>
    </div>
  );
  return (
    <>
      <label className="field toggle-field">
        <span className="field-label">{t('weak.row')}</span>
        <input type="checkbox" className="switch" checked={weak.on} onChange={(e) => setWeakPc(e.target.checked)} />
      </label>
      {hint('weak.hint')}
      <div className="field">
        <label className="field-label">{t('prefs.perf.mode')}</label>
        <div className="seg" role="group" aria-label={t('prefs.perf.mode')}>
          {PERF_MODE_IDS.map((m) => (
            <button key={m} className={perf.mode === m ? 'active' : ''} aria-pressed={perf.mode === m} onClick={() => setPerfMode(m)}>
              {t(`prefs.perf.${m}` as I18nKey)}
            </button>
          ))}
          {perf.mode === 'custom' && (
            <button className="active" aria-pressed disabled>
              {t('prefs.perf.custom')}
            </button>
          )}
        </div>
      </div>
      {hint(perf.mode === 'custom' ? 'prefs.perf.customHint' : (`prefs.perf.${perf.mode}Hint` as I18nKey))}
      <label className="field toggle-field">
        <span className="field-label">{t('prefs.perf.awake')}</span>
        <input type="checkbox" className="switch" checked={perf.keepAwake} onChange={(e) => setKeepAwake(e.target.checked)} />
      </label>
      {hint('prefs.perf.awakeHint')}
      {select(
        'export.encoder',
        prefs.encoder,
        [['auto', `${t('export.enc.auto')} — ${hw.length ? HW_ENCODER_NAMES[hw[0]] : t('export.enc.cpu')}`], ['cpu', t('export.enc.cpu')], ...hw.map((x) => [x, HW_ENCODER_NAMES[x]] as [string, string])],
        (x) => setPrefs({ encoder: x as EncoderChoice }),
      )}
      {hint('prefs.perf.encoderHint')}
      <button className="link-btn perf-advanced" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name={open ? 'chevronDown' : 'chevronRight'} size={12} />
        {t('prefs.perf.advanced')}
      </button>
      {open && (
        <>
          {select('prefs.perf.threads', v.threads, threadChoices(cpu, v.threads).map((n) => [n, n === 0 ? t('prefs.perf.threadsAuto', { n: cpu }) : String(n)]), (x) => setPerfOption({ threads: Number(x) }))}
          {hint('prefs.perf.threadsHint')}
          {select('prefs.perf.priority', v.priority, (['normal', 'below', 'low'] as const).map((p) => [p, t(`prefs.perf.prio.${p}` as I18nKey)]), (x) => setPerfOption({ priority: x as LoadPriority }))}
          {hint('prefs.perf.priorityHint')}
          {select('prefs.perf.preset', v.presetShift, [[0, t('prefs.perf.preset.default')], [1, t('prefs.perf.preset.faster')], [-1, t('prefs.perf.preset.slower')]], (x) => setPerfOption({ presetShift: Number(x) as -1 | 0 | 1 }))}
          {hint('prefs.perf.presetHint')}
          {select('prefs.perf.jobs', v.maxJobs, JOB_CHOICES.map((n) => [n, n === 0 ? t('prefs.perf.jobsAny') : String(n)]), (x) => setPerfOption({ maxJobs: Number(x) }))}
          {hint('prefs.perf.jobsHint')}
          <label className="field toggle-field">
            <span className="field-label">{t('prefs.perf.holdJobs')}</span>
            <input type="checkbox" className="switch" checked={v.holdJobs} onChange={(e) => setPerfOption({ holdJobs: e.target.checked })} />
          </label>
          {hint('prefs.perf.holdJobsHint')}
          {select('prefs.perf.pace', v.paceFps, PACE_CHOICES.map((n) => [n, n === 0 ? t('prefs.perf.paceNone') : t('prefs.perf.paceFps', { n })]), (x) => setPerfOption({ paceFps: Number(x) }))}
          {hint('prefs.perf.paceHint')}
        </>
      )}
      <label className="field toggle-field">
        <span className="field-label">{t('prefs.autoProxy')}</span>
        <input type="checkbox" className="switch" checked={prefs.autoProxy} onChange={(e) => setPrefs({ autoProxy: e.target.checked })} />
      </label>
      <label className="field toggle-field">
        <span className="field-label">{t('preview.useProxies')}</span>
        <input type="checkbox" className="switch" checked={prefs.useProxies} onChange={(e) => setPrefs({ useProxies: e.target.checked })} />
      </label>
    </>
  );
}

const KEY_SITES = { pexels: 'https://www.pexels.com/api/', pixabay: 'https://pixabay.com/api/docs/', shadertoy: 'https://www.shadertoy.com/myapps' } as const;
const KEY_NAMES = { pexels: 'Pexels', pixabay: 'Pixabay', shadertoy: 'Shadertoy' } as const;

function LibraryPage() {
  const t = useT();
  const keys = usePrefs((p) => p.libraryKeys);
  return (
    <>
      <p className="panel-hint" style={{ margin: 0 }}>
        {t('prefs.libraryHint')}
      </p>
      {(['pexels', 'pixabay', 'shadertoy'] as const).map((k) => (
        <div className="field" key={k}>
          <label className="field-label">{t('prefs.apiKey', { name: KEY_NAMES[k] })}</label>
          <div className="file-row">
            <input
              className="text-input"
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={keys[k] ?? ''}
              placeholder={t('prefs.apiKeyPlaceholder')}
              onChange={(e) => setPrefs({ libraryKeys: { ...keys, [k]: e.target.value.trim() } })}
            />
            <button className="btn" onClick={() => window.open(KEY_SITES[k], '_blank')}>
              {t('prefs.getKey')}
            </button>
          </div>
        </div>
      ))}
    </>
  );
}
