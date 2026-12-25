import { useEffect, useMemo, useRef, useState } from 'react';
import type { AppInfo, AutosaveData, EncoderChoice, ExportFormat, ExportQuality, HwEncoder } from '../../shared/api';
import { setPrefs, usePrefs } from '../store/prefs';
import { restoreAutosave } from '../store/autosave';
import { emptySlot, projectDuration } from '../core/project';
import { formatBytes, formatDuration } from '../core/time';
import { AUDIO_ONLY, runExport, type CancelToken, type ExportFailure, type ExportOutcome, type ExportProgress } from '../engine/exporter';
import type { ReadProblem, WriteProblem } from '../core/readProblem';
import { player } from '../engine/player';
import { useT, type I18nKey } from '../i18n';
import { api } from '../api';
import { APP_NAME, SITE_URL, SOURCE_URL } from '../../shared/brand';
import { markedRange, openDialog } from '../store/actions';
import { edit, useEditor } from '../store/editor';
import { Icon } from '../ui/Icon';
import { IconButton } from '../ui/controls';
import { deletePreset, saveExportPreset, usePresets, type ExportPreset } from '../store/presets';
import { Modal } from './Modal';
import { PrecheckPanel, usePrecheck } from './PrecheckPanel';
import { BackgroundDialog, FreezeHeroDialog, SubtitlesDialog } from './AiDialog';
import { CreditsDialog, EnhanceDialog, PasteAttributesDialog, VoiceoverDialog, type EnhanceKind } from './ToolDialogs';

const ENHANCE_KINDS: EnhanceKind[] = ['stabilize', 'slowmo', 'denoise', 'loudness', 'scenes', 'beats', 'duck', 'silence'];
import { PrefsDialog } from './PrefsDialog';
import { ShortcutsDialog } from './ShortcutsDialog';
import { ShadertoyDialog } from './ShadertoyDialog';
import { PublishDialog } from './PublishDialog';
import { LinkImportDialog } from './LinkImportDialog';
import { FillTemplateDialog, TemplatesDialog } from './TemplateDialogs';
import { NewProjectDialog } from './NewProjectDialog';
import { WelcomeDialog } from './Onboarding';
import { AutoMontageDialog } from './AutoMontageDialog';
import { DynamicDialog } from './DynamicDialog';

export function Dialogs() {
  const dialog = useEditor((s) => s.dialog);
  const recovery = useEditor((s) => s.recovery);
  const close = () => openDialog(null);
  if (recovery) return <RecoveryDialog data={recovery} />;
  if (dialog === 'export') return <ExportDialog onClose={close} />;
  if (dialog === 'settings') return <SettingsDialog onClose={close} />;
  if (dialog === 'about') return <AboutDialog onClose={close} />;
  if (dialog === 'shortcuts') return <ShortcutsDialog onClose={close} />;
  if (dialog === 'prefs') return <PrefsDialog onClose={close} />;
  if (dialog === 'ai-subs') return <SubtitlesDialog onClose={close} />;
  if (dialog === 'ai-bg') return <BackgroundDialog onClose={close} />;
  if (dialog === 'ai-hero') return <FreezeHeroDialog onClose={close} />;
  if (dialog === 'paste-attrs') return <PasteAttributesDialog onClose={close} />;
  if (dialog === 'voiceover') return <VoiceoverDialog onClose={close} />;
  if (dialog === 'credits') return <CreditsDialog onClose={close} />;
  if (dialog === 'shadertoy') return <ShadertoyDialog onClose={close} />;
  if (dialog === 'publish') return <PublishDialog onClose={close} />;
  if (dialog === 'link') return <LinkImportDialog onClose={close} />;
  if (dialog === 'templates') return <TemplatesDialog onClose={close} />;
  if (dialog === 'fillTemplate') return <FillTemplateDialog onClose={close} />;
  if (dialog === 'newProject') return <NewProjectDialog onClose={close} />;
  if (dialog === 'welcome') return <WelcomeDialog onClose={close} />;
  if (dialog === 'autoMontage') return <AutoMontageDialog onClose={close} />;
  if (dialog === 'dynamic') return <DynamicDialog onClose={close} />;
  if (dialog && ENHANCE_KINDS.includes(dialog as EnhanceKind)) return <EnhanceDialog kind={dialog as EnhanceKind} onClose={close} />;
  return null;
}

// ---------------------------------------------------------------------------
// Crash recovery and preferences

function RecoveryDialog({ data }: { data: AutosaveData }) {
  const t = useT();
  const dismiss = () => {
    useEditor.setState({ recovery: null });
    void api.autosaveClear();
  };
  return (
    <Modal
      title={t('recovery.title')}
      footer={
        <>
          <button className="btn" onClick={dismiss}>
            {t('recovery.discard')}
          </button>
          <button className="btn primary" onClick={() => restoreAutosave(data)}>
            {t('recovery.restore')}
          </button>
        </>
      }
    >
      <p style={{ margin: 0 }}>{t('recovery.text', { name: data.meta.name, time: new Date(data.savedAt).toLocaleString() })}</p>
      {data.meta.filePath && <p className="panel-hint" style={{ margin: 0, userSelect: 'text' }}>{data.meta.filePath}</p>}
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Export

const FORMATS: ExportFormat[] = ['mp4', 'mp4-hevc', 'webm', 'mov-prores', 'gif', 'mp3', 'wav'];
const EXT: Record<ExportFormat, string> = { mp4: 'mp4', 'mp4-hevc': 'mp4', webm: 'webm', 'mov-prores': 'mov', gif: 'gif', mp3: 'mp3', wav: 'wav' };
const HEIGHTS = [2160, 1440, 1080, 720, 480, 360];
const HW_NAMES: Record<HwEncoder, string> = { nvenc: 'NVIDIA NVENC', qsv: 'Intel Quick Sync', amf: 'AMD AMF' };

function even(n: number): number {
  return Math.max(2, Math.round(n / 2) * 2);
}

/** Ready-made export settings; `short` is the shorter side (0 = project size), fps 0 = project rate. */
const BUILTIN_EXPORTS: (Omit<ExportPreset, 'name'> & { nameKey: I18nKey })[] = [
  { id: 'b:youtube4k', nameKey: 'export.p.youtube4k', format: 'mp4', short: 2160, fps: 0, quality: 'high' },
  { id: 'b:youtube', nameKey: 'export.p.youtube', format: 'mp4', short: 1080, fps: 0, quality: 'high' },
  { id: 'b:social', nameKey: 'export.p.social', format: 'mp4', short: 1080, fps: 30, quality: 'high', bitrate: 12 },
  { id: 'b:messenger', nameKey: 'export.p.messenger', format: 'mp4', short: 720, fps: 30, quality: 'medium', bitrate: 3, audioBitrate: 128 },
  { id: 'b:master', nameKey: 'export.p.master', format: 'mov-prores', short: 0, fps: 0, quality: 'high' },
  { id: 'b:web', nameKey: 'export.p.web', format: 'webm', short: 1080, fps: 0, quality: 'medium' },
  { id: 'b:gif', nameKey: 'export.p.gif', format: 'gif', short: 480, fps: 15, quality: 'medium' },
  { id: 'b:mp3', nameKey: 'export.p.mp3', format: 'mp3', short: 0, fps: 0, quality: 'high' },
];
const AUDIO_RATES = [96, 128, 160, 192, 256, 320];

type ProjectSize = { width: number; height: number; fps: number };
/** The heights the Resolution list offers for a project of this height. */
function heightChoices(projectHeight: number): number[] {
  const list = new Set([projectHeight, ...HEIGHTS.filter((x) => x <= Math.max(projectHeight, 2160))]);
  return [...list].sort((a, b) => b - a);
}
/** What choosing a preset puts in the fields, for a project of this size (`short` is the shorter side). */
function presetFields(p: Pick<ExportPreset, 'format' | 'short' | 'fps' | 'quality' | 'bitrate' | 'audioBitrate'>, s: ProjectSize) {
  const landscape = s.width >= s.height;
  const height = p.short <= 0 ? s.height : landscape ? p.short : even((p.short * s.height) / s.width);
  return {
    format: p.format,
    height,
    customHeight: !heightChoices(s.height).includes(height),
    fps: p.fps > 0 ? p.fps : s.fps,
    quality: p.quality,
    bitrate: p.bitrate ?? null,
    audioBitrate: p.audioBitrate ?? 0,
  };
}
/**
 * Simple mode opens the window on a ready preset: YouTube 1080p for a wide project, TikTok, Reels, Shorts for a tall
 * or square one. A preset that would lower the project's frame rate is not used (TikTok, Reels, Shorts is 30 fps, so a
 * tall or square project at 50 or 60 fps): the window then opens on Custom settings at the project's size and rate.
 */
function simpleStart(s: ProjectSize) {
  const id = s.width > s.height ? 'b:youtube' : 'b:social';
  const p = BUILTIN_EXPORTS.find((x) => x.id === id);
  if (!p || (p.fps > 0 && p.fps < s.fps)) return null;
  return { id, ...presetFields(p, s) };
}

/** The short reason of each read problem (core/readProblem.ts PROBLEM_TEXT): the export window says it when it renders. */
const READ_PROBLEM: Record<ReadProblem, I18nKey> = { notFound: 'beat.errNotFound', noSound: 'beat.errNoSound', unreadable: 'beat.errUnreadable' };

/** The short reason of each write problem (core/readProblem.ts WRITE_PROBLEM_TEXT), as above. */
const WRITE_PROBLEM: Record<WriteProblem, I18nKey> = { noFolder: 'export.errNoFolder', noRights: 'export.errNoRights', noSpace: 'export.errNoSpace', unwritable: 'export.errUnwritable' };

/**
 * A failed export in the language the window shows (as engine/exporter.ts says it in `error`): the file it could
 * not read or write, and why; the text of a code of the main process; or the encoder's own words under a head in words.
 */
function readFailureText(t: ReturnType<typeof useT>, f: ExportFailure): string {
  if (f.what === 'code') return t(f.key, f.params);
  if (f.what === 'broke') return f.gone ? t('export.readGone', { name: f.name }) : t('export.readBroke', { name: f.name, time: formatDuration(f.at) });
  if (f.what === 'output') return t('export.writeFailed', { name: f.name, reason: t(WRITE_PROBLEM[f.problem]) });
  if (f.what === 'encoder') return f.said ? t('export.encoderFailed', { err: f.said }) : t('export.workerStopped');
  const reason = t(READ_PROBLEM[f.problem]);
  return f.what === 'frames' ? t('export.decodeFailed', { name: f.name, err: reason }) : t('export.soundFailed', { name: f.name, reason });
}

function ExportDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const project = useEditor((s) => s.project);
  const filePath = useEditor((s) => s.filePath);
  const s = project.settings;
  const duration = projectDuration(project);
  // Simple mode opens on a ready preset, filled in as choosing it fills the fields; the other mode on Custom settings.
  // Only the first render's value counts (the initial values below).
  const simple = usePrefs((p) => p.simpleMode);
  const initial = simple ? simpleStart(s) : null;
  const [format, setFormat] = useState<ExportFormat>(initial?.format ?? 'mp4');
  const [height, setHeight] = useState<number>(initial?.height ?? s.height);
  const [customHeight, setCustomHeight] = useState(initial?.customHeight ?? false);
  const [fps, setFps] = useState<number>(initial?.fps ?? s.fps);
  const [quality, setQuality] = useState<ExportQuality>(initial?.quality ?? 'high');
  /** Target video bitrate in Mbit/s; null uses the quality level. */
  const [bitrate, setBitrate] = useState<number | null>(initial?.bitrate ?? null);
  /** 0 = the format's default. */
  const [audioBitrate, setAudioBitrate] = useState(initial?.audioBitrate ?? 0);
  const [presetId, setPresetId] = useState(initial?.id ?? '');
  const myPresets = usePresets((p) => p.exports);
  const [outPath, setOutPath] = useState('');
  const [progress, setProgress] = useState<ExportProgress | null>(null);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<ExportOutcome | null>(null);
  const [paused, setPaused] = useState(false);
  const token = useRef<CancelToken>({ cancelled: false });
  const encoder = usePrefs((p) => p.encoder);
  // Plain values from the store: an object built in the selector would change on every read.
  const markIn = useEditor((s) => s.project.markIn ?? null);
  const markOut = useEditor((s) => s.project.markOut ?? null);
  const marked = useMemo(() => (markIn != null || markOut != null ? markedRange() : null), [markIn, markOut, duration]);
  const [useRange, setUseRange] = useState(!!marked);
  // Batch B (B1b): the pre-export check, on what this export would contain. Advice only.
  const check = usePrecheck({ presetId, format, range: useRange && marked ? marked : undefined });
  const [hw, setHw] = useState<HwEncoder[]>([]);
  useEffect(() => {
    void api.hwEncoders().then(setHw);
  }, []);

  const width = even((s.width * height) / s.height);
  const h = even(height);
  const audioOnly = AUDIO_ONLY.includes(format);
  const usesEncoderChoice = format === 'mp4' || format === 'mp4-hevc';
  const supportsBitrate = format === 'mp4' || format === 'mp4-hevc' || format === 'webm';
  const supportsAudioRate = format === 'mp4' || format === 'mp4-hevc' || format === 'webm' || format === 'mp3';
  /** Any manual change leaves the chosen preset. */
  const manual = <T,>(fn: (v: T) => void) => (v: T) => {
    fn(v);
    setPresetId('');
  };

  const applyPreset = (id: string) => {
    setPresetId(id);
    const p = BUILTIN_EXPORTS.find((x) => x.id === id) ?? myPresets.find((x) => x.id === id);
    if (!p) return;
    const f = presetFields(p, s);
    setFormat(f.format);
    setHeight(f.height);
    setCustomHeight(f.customHeight);
    setFps(f.fps);
    setQuality(f.quality);
    setBitrate(f.bitrate);
    setAudioBitrate(f.audioBitrate);
  };

  const saveAsPreset = async () => {
    const saved = await saveExportPreset({
      format,
      short: Math.min(width, h),
      fps,
      quality,
      bitrate: supportsBitrate && bitrate ? bitrate : undefined,
      audioBitrate: supportsAudioRate && audioBitrate ? audioBitrate : undefined,
    });
    if (saved) setPresetId(saved.id);
  };

  const estimate = (() => {
    if (!bitrate || !supportsBitrate) return null;
    const seconds = useRange && marked ? marked.end - marked.start : duration;
    const audio = (audioBitrate || (format === 'webm' ? 160 : 192)) * 1000;
    // In the interface language: «файл ≈ 45,2 МБ».
    return formatBytes(((bitrate * 1e6 + audio) / 8) * seconds, t);
  })();

  useEffect(() => {
    player.pause();
    const base = (project.name || 'video').replace(/[\\/:*?"<>|]/g, '_');
    const dir = filePath ? filePath.replace(/[\\/][^\\/]*$/, '') : '';
    setOutPath(dir ? `${dir}\\${base}.${EXT.mp4}` : '');
  }, [project.name, filePath]);

  // Keep the extension in sync with the chosen format.
  useEffect(() => {
    setOutPath((p) => (p ? p.replace(/\.[^.\\/]+$/, '') + '.' + EXT[format] : p));
    if (format === 'gif') {
      setHeight((x) => Math.min(x, 480));
      setFps((x) => Math.min(x, 15));
    }
  }, [format]);

  const heights = useMemo(() => heightChoices(s.height), [s.height]);

  const browse = async () => {
    const base = (project.name || 'video').replace(/[\\/:*?"<>|]/g, '_');
    const p = await api.saveFileDialog(outPath || `${base}.${EXT[format]}`, [{ name: t(`fmt.${format}` as I18nKey), extensions: [EXT[format]] }]);
    if (p) setOutPath(p);
    return p;
  };

  const start = async () => {
    // The check never holds the export back: one still running stops (findings already shown stay).
    if (check.running) check.cancel();
    let target = outPath;
    if (!target) {
      const p = await browse();
      if (!p) return;
      target = p;
    }
    token.current = { cancelled: false };
    setPaused(false);
    setRunning(true);
    setResult(null);
    setProgress(null);
    const range = useRange && marked ? marked : undefined;
    let r: ExportOutcome;
    try {
      r = await runExport(
        {
          outPath: target,
          format,
          width,
          height: h,
          fps,
          quality,
          bitrate: supportsBitrate && bitrate ? bitrate : undefined,
          audioBitrate: supportsAudioRate && audioBitrate ? audioBitrate : undefined,
          encoder,
          range,
        },
        setProgress,
        token.current,
      );
    } catch (e) {
      // Anything runExport throws is shown like a failed export.
      r = { ok: false, error: token.current.cancelled ? 'cancelled' : e instanceof Error ? e.message : String(e) };
    } finally {
      // Whatever happened, the dialog can be closed again.
      setRunning(false);
    }
    if (r.error === 'cancelled') {
      setProgress(null);
      return;
    }
    if (r.error === 'empty') {
      setResult({ ok: false, error: t('export.empty') });
      return;
    }
    // What the main process said, as errText (store/media.ts) gives it: without Electron's "Error invoking remote
    // method …" prefix (an export that went through the main process instead of the media worker), and a media path
    // the main process does not open (main/paths.ts NOT_LOCAL) in words.
    if (r.error) r = { ...r, error: r.error.replace(/^Error invoking remote method '[^']+': (Error: )?/, '').split('KADRO_NOT_LOCAL_FILE').join(t('media.notLocal')) };
    setResult(r);
    if (r.ok) setOutPath(target);
  };

  const pct = progress ? Math.round((progress.frame / progress.total) * 100) : 0;
  const eta = progress && progress.etaSeconds > 0 ? formatDuration(progress.etaSeconds) : '';

  return (
    <Modal
      title={t('export.title')}
      onClose={running ? undefined : onClose}
      width={560}
      footer={
        running ? (
          <>
            {!audioOnly && progress?.phase === 'render' && progress.frame > 0 && (
              <button
                className="btn"
                onClick={() => {
                  const next = !paused;
                  token.current.paused = next;
                  setPaused(next);
                }}
              >
                <Icon name={paused ? 'play' : 'pause'} size={16} />
                {t(paused ? 'export.resume' : 'export.pause')}
              </button>
            )}
            <button className="btn danger" onClick={() => (token.current.cancelled = true)}>
              {t('export.cancel')}
            </button>
          </>
        ) : (
          <>
            <button className="btn" onClick={onClose}>
              {t('common.close')}
            </button>
            <button className="btn primary" onClick={() => void start()} disabled={duration <= 0}>
              <Icon name="export" size={16} />
              {t('export.start')}
            </button>
          </>
        )
      }
    >
      {duration <= 0 && <div className="error-box">{t('export.empty')}</div>}
      {project.media.some(emptySlot) && (
        <p className="panel-hint" style={{ margin: 0 }}>
          {t('export.emptySlots')}{' '}
          <button className="link-btn" onClick={() => openDialog('fillTemplate')}>
            {t('tpl.fill')}
          </button>
        </p>
      )}
      <div className="field">
        <label className="field-label">{t('export.file')}</label>
        <div className="file-row">
          <input className="text-input" value={outPath} onChange={(e) => setOutPath(e.target.value)} disabled={running} />
          <button className="btn" onClick={() => void browse()} disabled={running}>
            {t('common.browse')}
          </button>
        </div>
      </div>
      <div className="field">
        <label className="field-label">{t('export.preset')}</label>
        <div className="file-row">
          <select className="select" value={presetId} disabled={running} onChange={(e) => applyPreset(e.target.value)}>
            <option value="">{t('export.preset.custom')}</option>
            <optgroup label={t('export.preset.builtIn')}>
              {BUILTIN_EXPORTS.map((p) => (
                <option key={p.id} value={p.id}>
                  {t(p.nameKey)}
                </option>
              ))}
            </optgroup>
            {myPresets.length > 0 && (
              <optgroup label={t('export.preset.mine')}>
                {myPresets.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
          <IconButton icon="save" title={t('presets.saveExport')} disabled={running} onClick={() => void saveAsPreset()} />
          {myPresets.some((p) => p.id === presetId) && (
            <IconButton icon="trash" title={t('common.delete')} disabled={running} onClick={() => void deletePreset('exports', presetId).then(() => setPresetId(''))} />
          )}
        </div>
      </div>
      <div className="grid-2">
        <div className="field">
          <label className="field-label">{t('export.format')}</label>
          <select className="select" value={format} disabled={running} onChange={(e) => manual(setFormat)(e.target.value as ExportFormat)}>
            {FORMATS.map((f) => (
              <option key={f} value={f}>
                {t(`fmt.${f}` as I18nKey)}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label className="field-label">{t('export.quality')}</label>
          <select
            className="select"
            value={supportsBitrate && bitrate ? 'bitrate' : quality}
            disabled={running}
            onChange={(e) => manual((v: string) => {
              if (v === 'bitrate') {
                // A sensible start: about 0.1 bit per pixel per frame.
                setBitrate(Math.max(1, Math.round((width * h * fps * 0.1) / 1e6)));
              } else {
                setBitrate(null);
                setQuality(v as ExportQuality);
              }
            })(e.target.value)}
          >
            <option value="high">{t('export.q.high')}</option>
            <option value="medium">{t('export.q.medium')}</option>
            <option value="low">{t('export.q.low')}</option>
            {supportsBitrate && <option value="bitrate">{t('export.q.bitrate')}</option>}
          </select>
        </div>
        {supportsBitrate && bitrate !== null && (
          <div className="field">
            <label className="field-label">{t('export.bitrate')}</label>
            <input
              className="text-input"
              type="number"
              min={0.5}
              max={400}
              step={0.5}
              value={bitrate}
              disabled={running}
              onChange={(e) => manual(setBitrate)(Math.min(400, Math.max(0.5, Number(e.target.value) || 0.5)))}
            />
          </div>
        )}
        {supportsAudioRate && (
          <div className="field">
            <label className="field-label">{t('export.audioBitrate')}</label>
            <select className="select" value={audioBitrate} disabled={running} onChange={(e) => manual(setAudioBitrate)(Number(e.target.value))}>
              <option value={0}>{t('export.audioAuto')}</option>
              {AUDIO_RATES.map((r) => (
                <option key={r} value={r}>
                  {r} kbit/s
                </option>
              ))}
            </select>
          </div>
        )}
        {!audioOnly && (
          <>
            <div className="field">
              <label className="field-label">{t('export.resolution')}</label>
              <select
                className="select"
                value={customHeight ? 'custom' : height}
                disabled={running}
                onChange={(e) => manual((v: string) => {
                  if (v === 'custom') setCustomHeight(true);
                  else {
                    setCustomHeight(false);
                    setHeight(Number(v));
                  }
                })(e.target.value)}
              >
                {heights.map((x) => (
                  <option key={x} value={x}>
                    {x === s.height ? t('export.projectRes', { w: s.width, h: s.height }) : `${even((s.width * x) / s.height)}×${even(x)}`}
                  </option>
                ))}
                <option value="custom">{customHeight ? `${width}×${h}` : t('export.customRes')}</option>
              </select>
            </div>
            {customHeight && (
              <div className="field">
                <label className="field-label">{t('export.height')}</label>
                <input
                  className="text-input"
                  type="number"
                  min={16}
                  max={8192}
                  step={2}
                  value={height}
                  disabled={running}
                  onChange={(e) => manual(setHeight)(Math.min(8192, Math.max(16, Number(e.target.value) || 16)))}
                />
              </div>
            )}
            <div className="field">
              <label className="field-label">{t('export.fps')}</label>
              <select className="select" value={fps} disabled={running} onChange={(e) => manual(setFps)(Number(e.target.value))}>
                {[...new Set([s.fps, 10, 12, 15, 23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 120])].sort((a, b) => a - b).map((x) => (
                  <option key={x} value={x}>
                    {t('common.fps', { fps: x })}
                  </option>
                ))}
              </select>
            </div>
          </>
        )}
        {marked && (
          <div className="field" style={{ gridColumn: '1 / -1' }}>
            <label className="field-label">{t('export.range')}</label>
            <div className="seg">
              <button className={!useRange ? 'active' : ''} disabled={running} onClick={() => setUseRange(false)}>
                {t('export.rangeAll')}
              </button>
              <button className={useRange ? 'active' : ''} disabled={running} onClick={() => setUseRange(true)}>
                {t('export.rangeMarked', { a: formatDuration(marked.start), b: formatDuration(marked.end) })}
              </button>
            </div>
          </div>
        )}
        {usesEncoderChoice && (
          <div className="field" style={{ gridColumn: '1 / -1' }}>
            <label className="field-label">{t('export.encoder')}</label>
            <select
              className="select"
              value={encoder}
              disabled={running}
              onChange={(e) => setPrefs({ encoder: e.target.value as EncoderChoice })}
            >
              <option value="auto">
                {t('export.enc.auto')}
                {hw.length ? ` — ${HW_NAMES[hw[0]]}` : ` — ${t('export.enc.cpu')}`}
              </option>
              <option value="cpu">{t('export.enc.cpu')}</option>
              {hw.map((x) => (
                <option key={x} value={x}>
                  {HW_NAMES[x]}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>
      <div className="panel-hint" style={{ margin: 0 }}>
        {t('export.summary', {
          duration: formatDuration(useRange && marked ? marked.end - marked.start : duration),
          w: audioOnly ? '—' : width,
          h: audioOnly ? '—' : h,
          fps: audioOnly ? '—' : fps,
        })}
        {estimate && ` · ${t('export.estimate', { size: estimate })}`}
      </div>
      <PrecheckPanel check={check} disabled={running || duration <= 0} />
      {(running || progress) && !result && (
        <div className="export-status">
          <div className="progress">
            <div style={{ width: `${pct}%` }} />
          </div>
          <div className="line">
            <span>
              {/* No report yet: how many frames there are is not known, so none are counted. */}
              {!progress
                ? t('export.preparing')
                : progress.phase === 'beats'
                  ? t('beat.working')
                  : progress.phase === 'sound'
                    ? t('export.mixing')
                    : progress.phase === 'finish'
                      ? t('export.encoding')
                      : progress.paused
                        ? t('export.paused', { n: progress.frame, total: progress.total })
                        : t('export.rendering', { n: progress.frame, total: progress.total })}
            </span>
            <span>{progress && progress.phase === 'render' && progress.frame > 0 && !progress.paused ? t('export.eta', { fps: progress.fps.toFixed(1), eta }) : ''}</span>
          </div>
        </div>
      )}
      {result?.ok && (
        <div className="success-box">
          <Icon name="check" size={20} />
          {/* styles.css: this column can shrink and wrap, so the button stays inside the box. */}
          <span>
            {t('export.done')}
            {result.stats && (
              <span className="panel-hint" style={{ display: 'block', margin: 0 }}>
                {t('export.doneStats', {
                  time: formatDuration(result.stats.seconds),
                  fps: (result.stats.frames / Math.max(0.001, result.stats.seconds)).toFixed(1),
                  encoder: result.encoder ?? '',
                })}
              </span>
            )}
          </span>
          <button className="btn small" onClick={() => api.showItemInFolder(outPath)}>
            {t('export.showFile')}
          </button>
        </div>
      )}
      {/* Music whose sound could not be read ("song.mp3: file not found"): a warning of its own under the result,
          said in the language the window shows now, reasons included. */}
      {result?.ok && !!result.beatErrors?.length && (
        <div className="export-warn">{t('export.noBeat', { list: result.beatErrors.map((x) => `${x.name}: ${t(READ_PROBLEM[x.problem])}`).join('; ') })}</div>
      )}
      {/* Files not found, whose pictures the export left out (as 0.4.1 did): one warning naming them («Цей файл…» for one). */}
      {result?.ok && !!result.missing?.length && (
        <div className="export-warn">{t(result.missing.length === 1 ? 'export.missingFile' : 'export.missingFiles', { list: result.missing.join(', ') })}</div>
      )}
      {/* Pictures that are there but could not be read (damaged), left out as 0.4.1 left them out: one more. */}
      {result?.ok && !!result.unreadable?.length && (
        <div className="export-warn">{t(result.unreadable.length === 1 ? 'export.unreadableFile' : 'export.unreadableFiles', { list: result.unreadable.join(', ') })}</div>
      )}
      {/* Files that broke off in the middle of a clip (damaged or incomplete): one line each, with the time from which
          the clip stands still or, on a speed curve, is silent. */}
      {result?.ok &&
        result.stops?.map((x, i) => (
          <div key={i} className="export-warn">
            {t(x.what === 'sound' ? 'export.soundStops' : 'export.pictureStops', { name: x.name, time: formatDuration(x.at) })}
          </div>
        ))}
      {result && !result.ok && (
        <>
          <strong className="error-title">{t('export.failed')}</strong>
          <div className="error-box">{result.failure ? readFailureText(t, result.failure) : result.error}</div>
        </>
      )}
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Project settings

const PRESETS: { key: I18nKey; w: number; h: number }[] = [
  { key: 'preset.landscape1080', w: 1920, h: 1080 },
  { key: 'preset.landscape4k', w: 3840, h: 2160 },
  { key: 'preset.landscape720', w: 1280, h: 720 },
  { key: 'preset.vertical', w: 1080, h: 1920 },
  { key: 'preset.square', w: 1080, h: 1080 },
  { key: 'preset.portrait', w: 1080, h: 1350 },
  { key: 'preset.classic', w: 1440, h: 1080 },
  { key: 'preset.cinema', w: 2560, h: 1080 },
];
const FPS_OPTIONS = [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60];

function SettingsDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const project = useEditor((s) => s.project);
  const [name, setName] = useState(project.name);
  const [w, setW] = useState(project.settings.width);
  const [h, setH] = useState(project.settings.height);
  const [fps, setFps] = useState(project.settings.fps);
  const [bg, setBg] = useState(project.settings.background);
  const preset = PRESETS.findIndex((p) => p.w === w && p.h === h);

  const apply = () => {
    edit((d) => {
      d.name = name.trim() || d.name;
      d.settings.width = even(Math.min(8192, Math.max(16, w)));
      d.settings.height = even(Math.min(8192, Math.max(16, h)));
      d.settings.fps = fps;
      d.settings.background = bg;
      // A format chosen by hand is no longer taken from the first video.
      delete d.autoFormat;
    });
    onClose();
  };

  return (
    <Modal
      title={t('settings.title')}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button className="btn primary" onClick={apply}>
            {t('common.apply')}
          </button>
        </>
      }
    >
      <div className="field">
        <label className="field-label">{t('settings.name')}</label>
        <input className="text-input" value={name} onChange={(e) => setName(e.target.value)} />
      </div>
      <div className="field">
        <label className="field-label">{t('settings.preset')}</label>
        <select
          className="select"
          value={preset}
          onChange={(e) => {
            const p = PRESETS[Number(e.target.value)];
            if (p) {
              setW(p.w);
              setH(p.h);
            }
          }}
        >
          {preset < 0 && <option value={-1}>{t('settings.custom')}</option>}
          {PRESETS.map((p, i) => (
            <option key={p.key} value={i}>
              {t(p.key)}
            </option>
          ))}
        </select>
      </div>
      <div className="grid-2">
        <div className="field">
          <label className="field-label">{t('settings.width')}</label>
          <input className="text-input" type="number" value={w} onChange={(e) => setW(Number(e.target.value))} />
        </div>
        <div className="field">
          <label className="field-label">{t('settings.height')}</label>
          <input className="text-input" type="number" value={h} onChange={(e) => setH(Number(e.target.value))} />
        </div>
        <div className="field">
          <label className="field-label">{t('settings.fps')}</label>
          <select className="select" value={fps} onChange={(e) => setFps(Number(e.target.value))}>
            {[...new Set([fps, ...FPS_OPTIONS])].sort((a, b) => a - b).map((x) => (
              <option key={x} value={x}>
                {x}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label className="field-label">{t('settings.background')}</label>
          <div className="color-row">
            <input type="color" value={bg} onChange={(e) => setBg(e.target.value)} />
            <span className="color-hex">{bg.toUpperCase()}</span>
          </div>
        </div>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------

function AboutDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const [info, setInfo] = useState<AppInfo | null>(null);
  useEffect(() => {
    void api.appInfo().then(setInfo);
  }, []);
  return (
    <Modal title={t('menu.about')} onClose={onClose} footer={<button className="btn" onClick={onClose}>{t('common.ok')}</button>}>
      <div className="row" style={{ alignItems: 'center', gap: 12 }}>
        <img className="brand-logo" src="./logo.png" alt="" draggable={false} style={{ width: 48, height: 48, flex: 'none', borderRadius: 'calc(10px * var(--r))' }} />
        <div>
          <div style={{ fontSize: 16, fontWeight: 600 }}>{APP_NAME} {info?.version}</div>
          <div className="panel-hint" style={{ margin: 0 }}>
            {t('app.tagline')}
          </div>
        </div>
      </div>
      <p style={{ margin: 0 }}>{t('about.text')}</p>
      <p className="panel-hint" style={{ margin: 0 }}>
        {t('about.license')}
      </p>
      <p className="panel-hint" style={{ margin: 0 }}>
        {t('about.rnnoise')}
      </p>
      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        <button className="btn primary" onClick={() => window.open(`${SITE_URL}#support`)}>
          {t('menu.support')}
        </button>
        <button className="btn" onClick={() => window.open(SITE_URL)}>
          {t('menu.website')}
        </button>
        <button className="btn" onClick={() => window.open(SOURCE_URL)}>
          {t('about.source')}
        </button>
      </div>
      {info && (
        <dl className="info-table">
          <dt>Electron</dt>
          <dd>{info.electron}</dd>
          <dt>Chromium</dt>
          <dd>{info.chrome}</dd>
          <dt>FFmpeg</dt>
          <dd style={{ userSelect: 'text' }}>{info.ffmpegVersion}</dd>
          <dt>{t('about.platform')}</dt>
          <dd>{info.platform}</dd>
        </dl>
      )}
    </Modal>
  );
}

