// Dynamic editing window: speed ramps, camera moves, effects on the beat, zoom
// cuts and boomerangs, each with presets shown as small pictures.
import { useEffect, useMemo, useState } from 'react';
import { create } from 'zustand';
import { BEAT_FX, CAMERA_MOVES, RAMP_PRESETS, rampSpeedAt, VELOCITY_STYLES, velocityShape, type BeatFx, type CameraMove, type RampPreset, type VelocityStyle } from '../core/dynamic';
import { clipEnd, findClip, projectDuration } from '../core/project';
import { beatSources, followedBeats, makeEffectBeat, MAX_ANALYSIS, pastAnalysisAt, timelineBeats } from '../core/rhythm';
import type { Clip } from '../core/types';
import { useFx } from '../engine/fx/registry';
import { fxThumbnail } from '../engine/fx/thumbs';
import { fxName } from '../engine/fx/types';
import { useLang, useT, type I18nKey } from '../i18n';
import { openDialog } from '../store/actions';
import { ensureBeats, foundNoBeat, gridFor, musicBeatStatus, useBeatScan } from '../store/beats';
import { applyBeatEffect, applyBeatFx, applyCameraMove, applyZoomCuts, beatTimes, clearMotion, makeBoomerang } from '../store/dynamic';
import { setPrefs, usePrefs } from '../store/prefs';
import { applySpeedRamp, applyVelocity } from '../store/speed';
import { toast, useEditor } from '../store/editor';
import { errText } from '../store/media';
import { Icon, type IconName } from '../ui/Icon';
import { SliderField, ToggleField } from '../ui/controls';
import { beatStatusText, firstBeatStatus } from './BeatControls';
import { Modal } from './Modal';

export type DynTool = 'ramp' | 'camera' | 'beat' | 'zoomCuts' | 'boomerang';

const useDynamic = create<{ tool: DynTool }>(() => ({ tool: 'ramp' }));

/** Opens the window on one of its tools. */
export function openDynamic(tool: DynTool): void {
  useDynamic.setState({ tool });
  openDialog('dynamic');
}

const TOOLS: { id: DynTool; icon: IconName; label: I18nKey }[] = [
  { id: 'ramp', icon: 'speed', label: 'dyn.ramp' },
  { id: 'camera', icon: 'camera', label: 'dyn.camera' },
  { id: 'beat', icon: 'music', label: 'dyn.beat' },
  { id: 'zoomCuts', icon: 'scissors', label: 'dyn.zoomCuts' },
  { id: 'boomerang', icon: 'loop', label: 'dyn.boomerang' },
];

// ---------------------------------------------------------------------------
// Small pictures of the presets

function RampGlyph({ preset, strength }: { preset: RampPreset; strength: number }) {
  // Speed on a log scale: 1× in the middle, 0.15× at the bottom, 6× at the top.
  const y = (s: number) => 30 - (Math.log(s) / Math.log(6)) * 26;
  const pts: string[] = [];
  for (let i = 0; i <= 40; i++) pts.push(`${(i / 40) * 100},${y(rampSpeedAt(preset, i / 40, strength)).toFixed(1)}`);
  return (
    <svg className="dyn-glyph" viewBox="-4 0 108 60" preserveAspectRatio="none">
      <line x1="0" x2="100" y1="30" y2="30" className="base" />
      <polyline points={pts.join(' ')} />
    </svg>
  );
}

/** Three beats of a velocity style: the speed between hits, on the same log scale as the ramps. */
function VelocityGlyph({ style, strength }: { style: VelocityStyle; strength: number }) {
  const ratio = velocityRatio(strength);
  const y = (fast: number) => 30 - ((fast ? 0.5 : -0.5) * Math.log(ratio)) / Math.log(6) * 26;
  const pts: string[] = [];
  const beats = 3;
  for (let b = 0; b < beats; b++) for (const [u, f] of velocityShape(style)) pts.push(`${(((b + u) / beats) * 100).toFixed(1)},${y(f).toFixed(1)}`);
  return (
    <svg className="dyn-glyph" viewBox="-4 0 108 60" preserveAspectRatio="none">
      <line x1="0" x2="100" y1="30" y2="30" className="base" />
      {Array.from({ length: beats + 1 }, (_, b) => (
        <line key={b} x1={(b / beats) * 100} x2={(b / beats) * 100} y1="4" y2="56" className="base" />
      ))}
      <polyline points={pts.join(' ')} />
    </svg>
  );
}

/** Fastest over slowest speed of a velocity curve at a strength (1 = 6 times). */
function velocityRatio(strength: number): number {
  return Math.min(40, Math.pow(6, strength));
}

const CAMERA_PATHS: Record<CameraMove, string> = {
  zoomIn: 'M38 22h24v16H38zM30 14l8 8M70 14l-8 8M30 46l8-8M70 46l-8-8',
  zoomOut: 'M38 22h24v16H38zM38 22l-8-8M62 22l8-8M38 38l-8 8M62 38l8 8',
  panLeft: 'M30 16h40v28H30zM62 30H38M44 24l-6 6 6 6',
  panRight: 'M30 16h40v28H30zM38 30h24M56 24l6 6-6 6',
  panUp: 'M30 16h40v28H30zM50 38V22M44 28l6-6 6 6',
  panDown: 'M30 16h40v28H30zM50 22v16M44 32l6 6 6-6',
  handheld: 'M30 18h40v26H30zM24 30c4-4 6 4 10 0s6 4 10 0 6 4 10 0 6 4 10 0 6 4 10 0',
  pulse: 'M36 20h28v20H36zM30 14h40v32H30z',
  tilt: 'M33 21l36-6 4 24-36 6zM24 48a30 30 0 0 1 6-10',
};

function CameraGlyph({ move }: { move: CameraMove }) {
  return (
    <svg className="dyn-glyph" viewBox="20 8 60 44">
      <path d={CAMERA_PATHS[move]} />
    </svg>
  );
}

function BeatGlyph({ fx }: { fx: BeatFx }) {
  const beats = [10, 35, 60, 85];
  let d = '';
  if (fx === 'punch') d = beats.map((b) => `M${b} 46V14l12 32`).join('') + 'M0 46h100';
  if (fx === 'shake') d = beats.map((b) => `M${b} 30l3-14 3 26 3-20 3 12 3-4`).join('') + 'M0 30h100';
  if (fx === 'swing') d = beats.map((b, i) => `M${b} 30q6 ${i % 2 ? 22 : -22} 14 0`).join('') + 'M0 30h100';
  if (fx === 'blink') d = 'M0 14' + beats.map((b) => `H${b}V44l10-30`).join('') + 'H100';
  return (
    <svg className="dyn-glyph" viewBox="-4 6 108 48" preserveAspectRatio="none">
      <path d={d} />
    </svg>
  );
}

/** Built-in effects that hit on the beat of the music (they follow it live, with no keyframes). */
const LIVE_FX = ['fx.beatZoom', 'fx.beatFlash', 'fx.beatShake', 'fx.beatRgb', 'fx.beatGlitch', 'fx.beatBlur', 'fx.beatGlow', 'fx.beatImpact'];

/** The effect's own picture, the same one as in the Effects tab. */
function FxThumb({ id }: { id: string }) {
  const def = useFx((s) => s.defs[id]);
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    if (def) void fxThumbnail(def).then((u) => alive && setUrl(u));
    return () => {
      alive = false;
    };
  }, [def]);
  return url ? <img className="dyn-thumb" src={url} alt="" draggable={false} /> : <div className="dyn-thumb" />;
}

// ---------------------------------------------------------------------------

type Span = { start: number; end: number };

/**
 * The stretches of the timeline a live effect on the beat plays over, as applyBeatEffect
 * makes it: each clip it goes on (unlocked pictures, not colour clips), or the one layer
 * over them all (over the project without any).
 */
function liveSpans(ids: string[], wholeFrame: boolean): Span[] {
  const p = useEditor.getState().project;
  const clips: Clip[] = [];
  for (const id of ids) {
    const f = findClip(p, id);
    if (f && !f.track.locked && f.clip.type !== 'audio' && f.clip.type !== 'color') clips.push(f.clip);
  }
  if (!wholeFrame) return clips.map((c) => ({ start: c.start, end: clipEnd(c) }));
  if (clips.length === 0) return [{ start: 0, end: projectDuration(p) }];
  return [{ start: Math.min(...clips.map((c) => c.start)), end: Math.max(...clips.map(clipEnd)) }];
}

/** Runs `job` and gives back what it returned with the texts of the toasts shown meanwhile (ensureBeats tells each file it could not read). */
async function whileToasting<T>(job: () => Promise<T>): Promise<[T, Set<string>]> {
  const told = new Set<string>();
  const unsub = useEditor.subscribe((s, prev) => {
    if (s.toasts === prev.toasts) return;
    const seen = new Set(prev.toasts.map((x) => x.id));
    for (const x of s.toasts) if (!seen.has(x.id)) told.add(x.text);
  });
  try {
    return [await job(), told];
  } finally {
    unsub();
  }
}

export function DynamicDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const tool = useDynamic((s) => s.tool);
  const selection = useEditor((s) => s.selection);
  const project = useEditor((s) => s.project);
  const clips = useMemo(() => selection.map((id) => findClip(project, id)?.clip).filter((c): c is Clip => !!c), [selection, project]);
  const visual = clips.filter((c) => c.type !== 'audio');
  const video = visual.find((c) => c.type === 'video');
  const lang = useLang((s) => s.lang);
  const defs = useFx((s) => s.defs);
  // Where the beat can come from (beatSources): music files on the timeline, the longest clip of each, those with
  // a steady beat first, those analysed without any beat after those with a weak one (foundNoBeat: known from
  // this session's analyses, hence the scan's rev); then the sound of videos whose beat was found by hand (a
  // video's own sound is never analysed on its own). Music whose beat the user removed is listed too: moves
  // written as keyframes analyse it for their run, live effects say that its beat was removed.
  const scan = useBeatScan((s) => s.rev);
  const music = useMemo(() => beatSources(project, foundNoBeat), [project, scan]);

  // A ready ramp, or a velocity style that follows the beat.
  const [ramp, setRamp] = useState<RampPreset | VelocityStyle>('montage');
  const keepLength = usePrefs((p) => p.speedKeepLength);
  const [strength, setStrength] = useState(100);
  const [keepSound, setKeepSound] = useState(true);
  const [move, setMove] = useState<CameraMove>('zoomIn');
  // Either a built-in effect on the beat (an id from LIVE_FX) or a keyframed move.
  const [beatFx, setBeatFx] = useState<string>(LIVE_FX[0]);
  const [wholeFrame, setWholeFrame] = useState(false);
  const [withBlur, setWithBlur] = useState(true);
  // 'all' (live effects: every music file on the timeline; moves written as keyframes: the music with the steadiest
  // beat), a music clip's id, or 'markers'.
  const [beatSource, setBeatSource] = useState<string>(() => (music.length ? 'all' : 'markers'));
  const [every, setEvery] = useState(1);
  const [zoom, setZoom] = useState(0.15);
  const [push, setPush] = useState(false);
  const [cycles, setCycles] = useState(1);
  const [busy, setBusy] = useState(false);

  const k = strength / 100;
  const target = tool === 'ramp' || tool === 'boomerang' ? video : visual[0];
  const live = LIVE_FX.includes(beatFx);
  // Moves written as keyframes need the beats of one clip. Left at 'all', that is the music with the steadiest beat:
  // the first of beatSources once the music is analysed at Apply. With one source it is the one shown; with several
  // the list says so ('all' as its own choice), as the analysis may put another file first.
  const src = live || beatSource !== 'all' ? beatSource : music.length > 1 ? 'all' : (music[0]?.id ?? 'markers');
  const velocity = (VELOCITY_STYLES as readonly string[]).includes(ramp) ? (ramp as VelocityStyle) : null;
  // An effect over the whole picture needs no clip: its layer then spans the project.
  const layerOnly = tool === 'beat' && live && wholeFrame;
  const ready = (!!target || layerOnly) && !busy && (tool !== 'zoomCuts' || visual.length >= 1) && (tool !== 'beat' || src !== 'markers' || project.markers.length > 0);

  const apply = async () => {
    if (!target && !layerOnly) return;
    // The tools leave clips on locked tracks alone: when every clip this Apply would change is on one, say so (the
    // window stays open) rather than "no beats" or nothing at all. A layer over the whole picture goes on a new track.
    const ids = (tool === 'ramp' || tool === 'boomerang') && target ? [target.id] : visual.map((c) => c.id);
    const now = useEditor.getState().project;
    if (!layerOnly && ids.length > 0 && ids.every((id) => findClip(now, id)?.track.locked)) {
      toast(t('dyn.clipLocked'), 'error');
      return;
    }
    setBusy(true);
    // The toasts the beat search showed during this Apply (each file it could not read): none is told twice.
    let told = new Set<string>();
    try {
      if (tool === 'beat' && live) {
        const viaMarkers = src === 'markers';
        let media: string | undefined;
        if (src === 'all') {
          // Grids are found on their own here; one the analysis doubts is kept too, marked weak (it adds no beats next to steady music).
          [, told] = await whileToasting(() => ensureBeats());
          // The clips it goes on get no beat at all: say why, as their beat field would (the first status of them all).
          const q = useEditor.getState().project;
          const runtime = useEditor.getState().runtime;
          const first = firstBeatStatus(liveSpans(visual.map((c) => c.id), wholeFrame).map((span) => ({ span, info: musicBeatStatus(q, runtime, undefined, span) })));
          if (first && first.info.status !== 'ok') {
            const text = beatStatusText(t, q, first.info, 'live', first.span.start, first.span.end);
            // A file that could not be read: ensureBeats has just said so, once is enough.
            if (text && !told.has(text)) toast(text, 'error');
            setBusy(false);
            return;
          }
        } else if (!viaMarkers) {
          // One music file chosen: the effect follows only it, with whatever beat it has (found now if need be).
          media = music.find((c) => c.id === src)?.mediaId ?? undefined;
          // Its beat was removed: the effect would never hit, until Find the beat brings the beat back.
          const file = media ? useEditor.getState().project.media.find((m) => m.id === media) : undefined;
          if (file?.beatsOff) {
            toast(t('beat.removed', { name: file.name }), 'error');
            setBusy(false);
            return;
          }
          if (!media || !(await gridFor(media))) {
            toast(t('beat.none'), 'error');
            setBusy(false);
            return;
          }
          // Its clips all play a long file past the stretch its beat is found in: the effect would never hit.
          const q = useEditor.getState().project;
          if (followedBeats(q, { media }).length === 0 && pastAnalysisAt(q, -Infinity, Infinity, media)) {
            toast(t('beat.pastAnalysis', { min: MAX_ANALYSIS / 60 }), 'error');
            setBusy(false);
            return;
          }
        }
        const beat = makeEffectBeat(every === 1 ? undefined : every === 2 ? [1, 0] : [1, 0, 0, 0], viaMarkers, media);
        const n = applyBeatEffect(visual.map((c) => c.id), beatFx, beat, k, wholeFrame, withBlur);
        toast(n ? t(wholeFrame ? 'dyn.beatLayerDone' : 'dyn.beatFxDone', { n }) : t('dyn.needClip'), n ? 'success' : 'error');
        if (!n) {
          setBusy(false);
          return;
        }
        // Clips over music that plays a long file past the stretch its beat is found in get no beats there.
        if (!viaMarkers) {
          const q = useEditor.getState().project;
          const runtime = useEditor.getState().runtime;
          const past = liveSpans(visual.map((c) => c.id), wholeFrame).filter((span) => musicBeatStatus(q, runtime, media, span).status === 'pastAnalysis').length;
          // Over the whole picture the effect is on one layer, not on clips.
          if (past) toast(wholeFrame ? t('dyn.beatPastLayer', { min: MAX_ANALYSIS / 60 }) : t('dyn.beatPastSome', { n: past, min: MAX_ANALYSIS / 60 }), 'error');
        }
      } else if (!target) {
        setBusy(false);
        return;
      } else if (tool === 'ramp' && velocity) {
        let n: number;
        [n, told] = await whileToasting(() => applyVelocity(target.id, velocity, velocityRatio(k), every, keepSound));
        // -1: no room at this speed, or too many beats under the clip for one curve (a sparser
        // 'How often' fits); the store has said which. The window stays open either way.
        if (n === 0) {
          // Why the clip has no beat under it (velocity follows all the music), as its beat field would say.
          const q = useEditor.getState().project;
          const c = findClip(q, target.id)?.clip ?? target;
          const span = { start: c.start, end: clipEnd(c) };
          let text = beatStatusText(t, q, musicBeatStatus(q, useEditor.getState().runtime, undefined, span), 'velocity', span.start, span.end);
          // Beats fall under the clip, but none of those 'How often' counts (every other one, the first of each bar):
          // a short clip. Every beat does count (applyVelocity takes the beats strictly inside the clip).
          if (!text && every > 1 && timelineBeats(q).some((b) => b.time > span.start + 1e-3 && b.time < span.end - 1e-3)) {
            text = t('dyn.velocityEvery', { every: t(every === 2 ? 'beat.every2' : 'beat.every4') });
          }
          text ??= t('dyn.velocityNone');
          // A file that could not be read: ensureBeats has just said so, once is enough.
          if (!told.has(text)) toast(text, 'error');
        }
        if (n <= 0) {
          setBusy(false);
          return;
        }
        toast(t('dyn.velocityDone', { n }), 'success');
      } else if (tool === 'ramp') {
        // Refused (no room for the ramp at this speed: the store has said so): the window stays open.
        if (!applySpeedRamp(target.id, ramp as RampPreset, k, keepSound, keepLength)) {
          setBusy(false);
          return;
        }
        toast(t('dyn.rampDone'), 'success');
      } else if (tool === 'camera') {
        applyCameraMove(visual.map((c) => c.id), move, k, withBlur);
      } else if (tool === 'beat') {
        let from = src;
        // The file the window picked when its list said «Music with the steadiest beat»: named when it is done.
        let chosen: string | null = null;
        // 'Beat from' left at its default: the music is analysed first, so that a file with a steady beat comes first
        // (beatSources). If that first file cannot be read, the search has said so and Apply stops there (catch).
        if (beatSource === 'all') {
          [, told] = await whileToasting(() => ensureBeats());
          const q = useEditor.getState().project;
          const first = beatSources(q, foundNoBeat)[0];
          // Even the first file was analysed without a beat (a held sound such as a tone or a pad bed, or none at all):
          // no file has one to give. Its grid is not taken (nor stored with the project); picked in the list by name, it
          // still is. The same when the list names the only music file («Music: tone.mp3»): the default is no choice of
          // that file (AP-beat#1, round 2e).
          const firstFile = first?.mediaId ? q.media.find((m) => m.id === first.mediaId) : undefined;
          // Music whose beat the user removed is not searched (it comes last, so it is first only without other music):
          // analysed now for this run, as the moves would analyse it (nothing is stored), so that the first Apply in a
          // session answers as the next one does (round 2e review).
          if (firstFile?.beatsOff) await gridFor(firstFile.id);
          if (firstFile && foundNoBeat(firstFile)) {
            toast(t('beat.noBeatIn', { name: firstFile.name }), 'error');
            setBusy(false);
            return;
          }
          from = first?.id ?? 'markers';
          if (src === 'all') chosen = first?.name ?? null;
        }
        const { times } = await beatTimes(from === 'markers' ? { kind: 'markers' } : { kind: 'music', clipId: from });
        const hits = applyBeatFx(visual.map((c) => c.id), beatFx as BeatFx, times, every, k, withBlur);
        toast(hits ? (chosen !== null ? t('dyn.beatDoneFrom', { n: hits, name: chosen }) : t('dyn.beatDone', { n: hits })) : t('dyn.beatNone'), hits ? 'success' : 'error');
        if (!hits) {
          setBusy(false);
          return;
        }
      } else if (tool === 'zoomCuts') {
        const n = applyZoomCuts(visual.map((c) => c.id), zoom, push);
        toast(n ? t('dyn.zoomCutsDone', { n }) : t('dyn.zoomCutsNone'), n ? 'success' : 'error');
        if (!n) {
          setBusy(false);
          return;
        }
      } else if (tool === 'boomerang') {
        if (!(await makeBoomerang(target.id, cycles))) {
          setBusy(false);
          return;
        }
      }
      onClose();
    } catch (e) {
      // A file that could not be read: told once (the search before may have said so already).
      const text = errText(e);
      if (!told.has(text)) toast(text, 'error');
      setBusy(false);
    }
  };

  const strengthField = <SliderField label={t('dyn.strength')} value={strength} min={30} max={200} step={5} unit="%" defaultValue={100} onChange={(v) => setStrength(v)} />;

  return (
    <Modal
      title={t('dyn.title')}
      onClose={busy ? undefined : onClose}
      width={700}
      footer={
        <>
          {tool === 'camera' || tool === 'beat' ? (
            <button className="btn" disabled={busy || visual.length === 0} onClick={() => (clearMotion(visual.map((c) => c.id)), onClose())}>
              {t('dyn.clearMotion')}
            </button>
          ) : null}
          <span style={{ flex: 1 }} />
          <button className="btn" disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button className="btn primary" disabled={!ready} onClick={() => void apply()}>
            {busy ? t('dyn.working') : t('dyn.apply')}
          </button>
        </>
      }
    >
      <div className="dyn-tabs">
        {TOOLS.map((x) => (
          <button key={x.id} className={tool === x.id ? 'active' : ''} onClick={() => useDynamic.setState({ tool: x.id })}>
            <Icon name={x.icon} size={16} />
            {t(x.label)}
          </button>
        ))}
      </div>
      <p className="panel-hint" style={{ margin: 0 }}>
        {t(`dyn.${tool}Hint` as I18nKey)}
      </p>
      <div className="dyn-target">
        {layerOnly && !target ? (
          <>
            <Icon name="layers" size={14} />
            {t('dyn.wholeProject')}
          </>
        ) : target ? (
          <>
            <Icon name={target.type === 'video' ? 'film' : 'image'} size={14} />
            {tool === 'camera' || tool === 'beat' || tool === 'zoomCuts'
              ? visual.length > 1
                ? t('dyn.targets', { n: visual.length })
                : target.name
              : target.name}
          </>
        ) : (
          <span className="dyn-warn">{t(tool === 'ramp' || tool === 'boomerang' ? 'dyn.needVideo' : 'dyn.needClip')}</span>
        )}
      </div>

      {tool === 'ramp' && (
        <>
          <span className="dyn-sub">{t('dyn.velocity')}</span>
          <div className="dyn-grid">
            {VELOCITY_STYLES.map((v) => (
              <button key={v} className={`np-card dyn-card ${ramp === v ? 'active' : ''}`} onClick={() => setRamp(v)}>
                <VelocityGlyph style={v} strength={k} />
                <strong>{t(`dyn.v.${v}` as I18nKey)}</strong>
              </button>
            ))}
          </div>
          <span className="dyn-sub">{t('dyn.ramps')}</span>
          <div className="dyn-grid">
            {RAMP_PRESETS.map((r) => (
              <button key={r} className={`np-card dyn-card ${ramp === r ? 'active' : ''}`} onClick={() => setRamp(r)}>
                <RampGlyph preset={r} strength={k} />
                <strong>{t(`dyn.r.${r}` as I18nKey)}</strong>
              </button>
            ))}
          </div>
          <p className="panel-hint" style={{ margin: 0 }}>
            {t(velocity ? 'dyn.velocityHint' : 'dyn.rampsHint')}
          </p>
          {velocity && (
            <div className="field">
              <label className="field-label">{t('dyn.every')}</label>
              <div className="seg">
                {[1, 2, 4].map((n) => (
                  <button key={n} className={every === n ? 'active' : ''} onClick={() => setEvery(n)}>
                    {t(n === 1 ? 'beat.every1' : n === 2 ? 'beat.every2' : 'beat.every4')}
                  </button>
                ))}
              </div>
            </div>
          )}
          {strengthField}
          {!velocity && <ToggleField label={t('speed.keepLength')} value={keepLength} onChange={(v) => setPrefs({ speedKeepLength: v })} />}
          <ToggleField label={t('dyn.keepSound')} value={keepSound} onChange={setKeepSound} />
        </>
      )}

      {tool === 'camera' && (
        <>
          <div className="dyn-grid">
            {CAMERA_MOVES.map((m) => (
              <button key={m} className={`np-card dyn-card ${move === m ? 'active' : ''}`} onClick={() => setMove(m)}>
                <CameraGlyph move={m} />
                <strong>{t(`dyn.c.${m}` as I18nKey)}</strong>
              </button>
            ))}
          </div>
          {strengthField}
          <ToggleField label={t('dyn.withBlur')} value={withBlur} onChange={setWithBlur} />
        </>
      )}

      {tool === 'beat' && (
        <>
          <span className="dyn-sub">{t('dyn.beatLive')}</span>
          <div className="dyn-grid">
            {LIVE_FX.filter((id) => defs[id]).map((id) => (
              <button key={id} className={`np-card dyn-card ${beatFx === id ? 'active' : ''}`} onClick={() => setBeatFx(id)}>
                <FxThumb id={id} />
                <strong>{fxName(defs[id], lang)}</strong>
              </button>
            ))}
          </div>
          <span className="dyn-sub">{t('dyn.beatKeys')}</span>
          <div className="dyn-grid">
            {BEAT_FX.map((f) => (
              <button key={f} className={`np-card dyn-card ${beatFx === f ? 'active' : ''}`} onClick={() => setBeatFx(f)}>
                <BeatGlyph fx={f} />
                <strong>{t(`dyn.b.${f}` as I18nKey)}</strong>
              </button>
            ))}
          </div>
          <p className="panel-hint" style={{ margin: 0 }}>
            {t(live ? 'dyn.beatLiveHint' : 'dyn.beatKeysHint')}
          </p>
          <div className="grid-2">
            <div className="field">
              <label className="field-label">{t('dyn.beatSource')}</label>
              <select className="select" value={src} onChange={(e) => setBeatSource(e.target.value)}>
                {live && music.length > 0 && <option value="all">{t('beat.allMusic')}</option>}
                {!live && music.length > 1 && <option value="all">{t('dyn.fromSteady')}</option>}
                {music.map((c) => (
                  <option key={c.id} value={c.id}>
                    {t('dyn.fromMusic', { name: c.name })}
                  </option>
                ))}
                <option value="markers">{t('dyn.fromMarkers', { n: project.markers.length })}</option>
              </select>
            </div>
            <div className="field">
              <label className="field-label">{t('dyn.every')}</label>
              <div className="seg">
                {[1, 2, 4].map((n) => (
                  <button key={n} className={every === n ? 'active' : ''} onClick={() => setEvery(n)}>
                    {t(n === 1 ? 'beat.every1' : n === 2 ? 'beat.every2' : 'beat.every4')}
                  </button>
                ))}
              </div>
            </div>
          </div>
          {strengthField}
          {live && <ToggleField label={t('dyn.wholeFrame')} value={wholeFrame} onChange={setWholeFrame} />}
          <ToggleField label={t('dyn.withBlur')} value={withBlur} onChange={setWithBlur} />
        </>
      )}

      {tool === 'zoomCuts' && (
        <>
          <div className="field">
            <label className="field-label">{t('dyn.zoomAmount')}</label>
            <div className="seg">
              {[0.1, 0.15, 0.2, 0.3].map((z) => (
                <button key={z} className={Math.abs(zoom - z) < 1e-6 ? 'active' : ''} onClick={() => setZoom(z)}>
                  {Math.round((1 + z) * 100)}%
                </button>
              ))}
            </div>
          </div>
          <ToggleField label={t('dyn.push')} value={push} onChange={setPush} />
        </>
      )}

      {tool === 'boomerang' && (
        <div className="field">
          <label className="field-label">{t('dyn.cycles')}</label>
          <div className="seg">
            {[1, 2, 3].map((n) => (
              <button key={n} className={cycles === n ? 'active' : ''} onClick={() => setCycles(n)}>
                {n}×
              </button>
            ))}
          </div>
        </div>
      )}
    </Modal>
  );
}
