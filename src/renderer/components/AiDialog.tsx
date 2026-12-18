import { useEffect, useMemo, useRef, useState } from 'react';
import { autoSubtitles, freezeCutout, removeBackground, type CancelFlag } from '../ai/tasks';
import { asrLanguageOptions, deviceAsrLanguage, loadSystemLanguages, systemLanguages } from '../ai/languages';
import { ASR_MODELS, MATTE_MODEL, type AiProgress } from '../ai/protocol';
import { oneGroup } from '../core/links';
import { findClip, mediaMap } from '../core/project';
import { clipHasAudio } from '../core/scene';
import type { Clip, Project } from '../core/types';
import { useLang, useT, type I18nKey } from '../i18n';
import { toast, useEditor } from '../store/editor';
import { errText } from '../store/media';
import { Icon } from '../ui/Icon';
import { Modal } from './Modal';

/**
 * The clip a one-clip tool takes from the selection: the selected clip, or, with linking on, the first
 * one `fits` of one linked group: a click on a video with sound selects the picture with its sound
 * (AC2-tools#3, as Ctrl+R takes it).
 */
function selectedOne(p: Project, selection: string[], linking: boolean, fits: (c: Clip) => boolean): Clip | null {
  if (selection.length !== 1 && !(linking && oneGroup(p, selection))) return null;
  for (const id of selection) {
    const c = findClip(p, id)?.clip;
    if (c && fits(c)) return c;
  }
  return null;
}

/**
 * The bar and its label show one value: whole percents rounded down, «100%» only once the stage is done
 * and never while «Cancel» can still stop the work (`stoppable`: then 99% at most), as the enhancement
 * dialog does (AC2-media#2).
 */
function ProgressView({ p, stoppable = false }: { p: AiProgress | null; stoppable?: boolean }) {
  const t = useT();
  if (!p) return null;
  const label =
    p.stage === 'download' ? t('ai.downloading', { file: p.file ?? '' }) : p.stage === 'frames' ? t('ai.processing', { at: p.file ?? '' }) : t('ai.running');
  const percent = !(p.progress > 0) ? 0 : p.progress >= 1 && !stoppable ? 100 : Math.min(99, Math.floor(p.progress * 100 + 1e-9));
  return (
    <div className="export-status">
      <div className={`progress ${p.stage === 'run' ? 'indeterminate' : ''}`}>
        <div style={{ width: `${percent}%` }} />
      </div>
      <div className="line">
        <span>{label}</span>
        <span>{p.stage !== 'run' ? `${percent}%` : ''}</span>
      </div>
    </div>
  );
}

export function SubtitlesDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const selected = useEditor((s) => {
    const media = mediaMap(s.project);
    return selectedOne(s.project, s.selection, s.linking, (c) => clipHasAudio(c, media));
  });
  const [model, setModel] = useState<string>(ASR_MODELS[1].id);
  // The device's language (the system's list arrives once the dialog is open): the language of every run
  // until the user picks another one in this dialog.
  const [device, setDevice] = useState<string>(() => deviceAsrLanguage(systemLanguages()));
  const [language, setLanguage] = useState<string>(device);
  const picked = useRef(false);
  const [scope, setScope] = useState<'clip' | 'project'>(selected ? 'clip' : 'project');
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<AiProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const size = ASR_MODELS.find((m) => m.id === model)?.size ?? 0;
  // 99 names from ICU, sorted: once per device and interface language, not on every progress update of a run.
  const lang = useLang((s) => s.lang);
  const languages = useMemo(() => asrLanguageOptions([device]), [device, lang]);

  useEffect(() => {
    let open = true;
    void loadSystemLanguages().then((tags) => {
      if (!open) return;
      const d = deviceAsrLanguage(tags);
      setDevice(d);
      if (!picked.current) setLanguage(d);
    });
    return () => {
      open = false;
    };
  }, []);

  const start = async () => {
    setRunning(true);
    setError(null);
    setProgress({ stage: 'run', progress: 0 });
    try {
      const n = await autoSubtitles(
        { model, language, clipId: scope === 'clip' && selected ? selected.id : null },
        setProgress,
      );
      toast(t('ai.subsDone', { n }), 'success');
      onClose();
    } catch (e) {
      setError(errText(e));
    } finally {
      setRunning(false);
    }
  };

  return (
    <Modal
      title={t('ai.subsTitle')}
      onClose={running ? undefined : onClose}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={running}>
            {t('common.cancel')}
          </button>
          <button className="btn primary" onClick={() => void start()} disabled={running}>
            <Icon name="sparkles" size={16} />
            {t('ai.start')}
          </button>
        </>
      }
    >
      <p className="panel-hint" style={{ margin: 0 }}>
        {t('ai.subsHint')}
      </p>
      <div className="seg">
        <button className={scope === 'clip' ? 'active' : ''} disabled={!selected || running} onClick={() => setScope('clip')}>
          {t('ai.scopeClip')}
        </button>
        <button className={scope === 'project' ? 'active' : ''} disabled={running} onClick={() => setScope('project')}>
          {t('ai.scopeProject')}
        </button>
      </div>
      <div className="grid-2">
        <div className="field">
          <label className="field-label">{t('ai.language')}</label>
          <select
            className="select"
            aria-label={t('ai.language')}
            value={language}
            disabled={running}
            onChange={(e) => {
              picked.current = true;
              setLanguage(e.target.value);
            }}
          >
            <optgroup label={t('ai.langCommon')}>
              {languages.common.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.label}
                </option>
              ))}
            </optgroup>
            <optgroup label={t('ai.langOther')}>
              {languages.other.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.label}
                </option>
              ))}
            </optgroup>
          </select>
        </div>
        <div className="field">
          <label className="field-label">{t('ai.model')}</label>
          <select className="select" value={model} disabled={running} onChange={(e) => setModel(e.target.value)}>
            {ASR_MODELS.map((m) => (
              <option key={m.id} value={m.id}>
                {t(m.key as I18nKey)} (~{t('storage.mb', { n: m.size })})
              </option>
            ))}
          </select>
        </div>
      </div>
      <p className="panel-hint" style={{ margin: 0 }}>
        {t('ai.privacy', { size })}
      </p>
      {running && <ProgressView p={progress} />}
      {error && <div className="error-box">{error}</div>}
    </Modal>
  );
}

/** Freeze frame with the person cut out of it (the AI model lifts them from the frame under the playhead). */
export function FreezeHeroDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const [seconds, setSeconds] = useState(2);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<AiProgress | null>(null);
  const [error, setError] = useState<string | null>(null);

  const start = async () => {
    setRunning(true);
    setError(null);
    setProgress({ stage: 'run', progress: 0 });
    try {
      if (await freezeCutout(setProgress, seconds)) {
        toast(t('ai.heroDone'), 'success');
        onClose();
      }
    } catch (e) {
      setError(errText(e));
    } finally {
      setRunning(false);
    }
  };

  return (
    <Modal
      title={t('ai.heroTitle')}
      onClose={running ? undefined : onClose}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={running}>
            {t('common.cancel')}
          </button>
          <button className="btn primary" onClick={() => void start()} disabled={running}>
            <Icon name="sparkles" size={16} />
            {t('ai.start')}
          </button>
        </>
      }
    >
      <p className="panel-hint" style={{ margin: 0 }}>
        {t('ai.heroHint')}
      </p>
      <div className="field">
        <label className="field-label">{t('ai.heroLength')}</label>
        <div className="seg">
          {[1, 2, 3, 5].map((n) => (
            <button key={n} className={seconds === n ? 'active' : ''} disabled={running} onClick={() => setSeconds(n)}>
              {t('prefs.seconds', { n })}
            </button>
          ))}
        </div>
      </div>
      <p className="panel-hint" style={{ margin: 0 }}>
        {t('ai.privacy', { size: MATTE_MODEL.size })}
      </p>
      {running && <ProgressView p={progress} />}
      {error && <div className="error-box">{error}</div>}
    </Modal>
  );
}

export function BackgroundDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const clip = useEditor((s) => selectedOne(s.project, s.selection, s.linking, (c) => c.type === 'video' || c.type === 'image'));
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<AiProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cancel = useRef<CancelFlag>({ cancelled: false });
  // «Cancel» stops a video between its frames: not once every frame is done (the copy is then being written
  // and put in place), and never a picture (one matte, nothing to stop between).
  const stoppable = running && clip?.type === 'video' && !(progress?.stage === 'frames' && progress.progress >= 1);

  const start = async () => {
    if (!clip) return;
    cancel.current = { cancelled: false };
    setRunning(true);
    setError(null);
    setProgress({ stage: 'run', progress: 0 });
    try {
      await removeBackground(clip.id, setProgress, cancel.current);
      toast(t('ai.bgDone'), 'success');
      onClose();
    } catch (e) {
      if (!cancel.current.cancelled) setError(errText(e));
    } finally {
      setRunning(false);
    }
  };

  return (
    <Modal
      title={t('ai.bgTitle')}
      onClose={running ? undefined : onClose}
      footer={
        running ? (
          <button className={stoppable ? 'btn danger' : 'btn'} disabled={!stoppable} onClick={() => (cancel.current.cancelled = true)}>
            {t('common.cancel')}
          </button>
        ) : (
          <>
            <button className="btn" onClick={onClose}>
              {t('common.cancel')}
            </button>
            <button className="btn primary" onClick={() => void start()} disabled={!clip}>
              <Icon name="sparkles" size={16} />
              {t('ai.start')}
            </button>
          </>
        )
      }
    >
      <p className="panel-hint" style={{ margin: 0 }}>
        {clip ? t('ai.bgHint', { name: clip.name }) : t('toast.selectClipFirst')}
      </p>
      <p className="panel-hint" style={{ margin: 0 }}>
        {t('ai.privacy', { size: MATTE_MODEL.size })}
      </p>
      {running && <ProgressView p={progress} stoppable={stoppable} />}
      {error && <div className="error-box">{error}</div>}
    </Modal>
  );
}
