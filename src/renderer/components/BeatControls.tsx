// The beat in the inspector: the grid of a music clip (find, correct, remove)
// and, for effects that hit on the beat, which beats they count.
import { useMemo } from 'react';
import { create } from 'zustand';
import { emptySlot, mediaMap } from '../core/project';
import { PROBLEM_TEXT } from '../core/readProblem';
import { beatSources, canDouble, carriesSound, makeEffectBeat, MAX_ANALYSIS, pastAnalysis, patternOf, soundOnTimeline, steadyBeatOn } from '../core/rhythm';
import type { Clip, EffectBeat, MediaAsset, Project } from '../core/types';
import { useT, type I18nKey } from '../i18n';
import { clearBeats, doubleBeats, findBeats, foundNoBeat, gridFor, halveBeats, musicBeatStatus, noBeatFound, readProblem, shiftBeats, useBeatScan, type MusicBeat, type MusicBeatStatus } from '../store/beats';
import { toast, useEditor } from '../store/editor';
import { errText } from '../store/media';
import { setPrefs, usePrefs } from '../store/prefs';
import { Section, ToggleField } from '../ui/controls';

type Translate = ReturnType<typeof useT>;

/** Files whose beat the user asked to find (Find the beat, Find again) and that are being listened to now. */
const useFinding = create<{ ids: readonly string[] }>(() => ({ ids: [] }));

/**
 * findBeats as the user runs it (the Beat section, the clip menu): while it listens, the Beat
 * section of that file says so and its button waits. A second press meanwhile does nothing.
 */
export async function findBeatsShown(mediaId: string): Promise<boolean> {
  if (useFinding.getState().ids.includes(mediaId)) return false;
  useFinding.setState((s) => ({ ids: [...s.ids, mediaId] }));
  try {
    return await findBeats(mediaId);
  } finally {
    useFinding.setState((s) => ({ ids: s.ids.filter((x) => x !== mediaId) }));
  }
}

/**
 * True while findBeatsShown listens to this file. The grid it has then is about to be replaced:
 * a removal meanwhile would be undone when the search ends (findBeats stores what it found), and
 * a correction lost, so the Beat section and the clip menu leave the grid alone until then.
 */
export function isFindingBeats(mediaId: string): boolean {
  return useFinding.getState().ids.includes(mediaId);
}

/**
 * What the Beat section says of a file without a grid: its beat was removed by the user; the
 * analysis found no beat in it (none at all, or a held sound such as a tone or a pad bed, whose
 * grid only Find the beat stores); or Kadro can find its beat (not analysed yet).
 */
export function beatHint(m: MediaAsset): I18nKey {
  if (m.beatsOff) return 'beat.removedHint';
  const none = noBeatFound(m);
  return none === 'held' ? 'beat.heldHint' : none === 'none' ? 'beat.noBeatHint' : 'beat.hint';
}

/** The beat grid of the music in a clip. */
export function BeatSection({ clip, m, defaultOpen }: { clip: Clip; m: MediaAsset; defaultOpen?: boolean }) {
  const t = useT();
  const snap = usePrefs((p) => p.snapBeats);
  const grid = m.beats;
  const finding = useFinding((s) => s.ids.includes(m.id));
  // An analysis that ends gives the project nothing when it finds no beat: its result is read here (beatHint).
  useBeatScan((s) => s.rev);
  // The last read of this file failed (this session): the short reason, until a read works. Worded here, on each
  // render, from what ffmpeg said (the runtime keeps that): a language switch words it again.
  const failed = useEditor((s) => s.runtime[m.id]?.beatError);
  const readError = failed && failed.path === m.path ? t('beat.unreadable', { name: m.name, reason: t(PROBLEM_TEXT[readProblem(failed.reason)]) }) : null;
  // A weak grid gives all the music nothing while another sound has a steady one (core/rhythm.ts gridCounts).
  const leftOut = useEditor((s) => !!grid?.weak && steadyBeatOn(s.project));
  // The clip plays a long file past the stretch its beat is found in. Said only where a beat is wanted from
  // it: not removed, and a grid or a music file (the search never analyses a video's own sound on its own).
  const past = pastAnalysis(clip, m) && !m.beatsOff && (!!grid || m.kind === 'audio');
  return (
    <Section id="beat" title={t('sec.beat')} defaultOpen={defaultOpen}>
      {grid ? (
        <>
          <span className="beat-info">{t('beat.info', { bpm: grid.bpm, n: grid.times.length })}</span>
          {/* While «Find again» listens, the grid shown is about to be replaced: nothing changes it meanwhile (isFindingBeats). */}
          <div className="row wrap">
            <button className="btn small" title={t('beat.halve')} disabled={finding} onClick={() => halveBeats(m.id)}>
              ÷2
            </button>
            <button className="btn small" title={t('beat.halveOdd')} disabled={finding} onClick={() => halveBeats(m.id, true)}>
              ÷2 ↔
            </button>
            {/* Off once twice as many beats would be too many or too close (canDouble). */}
            <button className="btn small" title={t(canDouble(grid) ? 'beat.double' : 'beat.doubleMax')} disabled={finding || !canDouble(grid)} onClick={() => doubleBeats(m.id)}>
              ×2
            </button>
            <button className="btn small" title={t('beat.earlier')} disabled={finding} onClick={() => shiftBeats(m.id, -0.01)}>
              ◀ 10
            </button>
            <button className="btn small" title={t('beat.later')} disabled={finding} onClick={() => shiftBeats(m.id, 0.01)}>
              10 ▶
            </button>
          </div>
          <div className="row wrap">
            <button className="btn small" disabled={finding} onClick={() => void findBeatsShown(m.id)}>
              {t('beat.again')}
            </button>
            <button className="btn small" disabled={finding} onClick={() => clearBeats(m.id)}>
              {t('beat.remove')}
            </button>
          </div>
          <ToggleField label={t('beat.snap')} value={snap} onChange={(v) => setPrefs({ snapBeats: v })} />
        </>
      ) : (
        <>
          <span className="panel-hint" style={{ margin: 0 }}>
            {t(beatHint(m))}
          </span>
          {/* A video's own sound is analysed only when asked to. */}
          {m.kind !== 'audio' && !m.beatsOff && (
            <span className="panel-hint" style={{ margin: 0 }}>
              {t('beat.videoHint')}
            </span>
          )}
          <button className="btn small" disabled={!m.path || finding} onClick={() => void findBeatsShown(m.id)} data-clip={clip.id}>
            {t('beat.find')}
          </button>
        </>
      )}
      {finding ? <span className="beat-status">{t('beat.working')}</span> : readError && <span className="beat-warn">{readError}</span>}
      {leftOut && <span className="beat-warn">{t('beat.weakHint')}</span>}
      {past && <span className="beat-warn">{t('beat.pastAnalysis', { min: MAX_ANALYSIS / 60 })}</span>}
    </Section>
  );
}

/** Where a beat status is told: an effect's beat field, or the Dynamics window's live effects and velocity on the beat. */
export type BeatPlace = 'field' | 'live' | 'velocity';

/** musicBeatStatus's order (store/beats.ts STATUS_ORDER): the best news first. */
const STATUS_ORDER: readonly MusicBeatStatus[] = ['ok', 'searching', 'unreadable', 'pastAnalysis', 'unsteady', 'notAnalysed', 'off', 'outside', 'noMusic'];

/** Of the statuses of several stretches (the clips the Dynamics window works on), the one musicBeatStatus would tell first. */
export function firstBeatStatus<T extends { info: MusicBeat }>(list: readonly T[]): T | undefined {
  let best: T | undefined;
  for (const x of list) if (!best || STATUS_ORDER.indexOf(x.info.status) < STATUS_ORDER.indexOf(best.info.status)) best = x;
  return best;
}

/**
 * The first file whose sound plays somewhere in [from, to) and that `keep` accepts. As in musicBeatStatus, a file
 * that is not there counts (also one whose path was an address, taken away), an empty template slot does not.
 */
function soundIn(p: Project, from: number, to: number, keep: (m: MediaAsset) => boolean): MediaAsset | undefined {
  const media = mediaMap(p);
  for (const tr of p.tracks) {
    for (const c of tr.clips) {
      if (!c.mediaId || !carriesSound(c) || c.start >= to || c.start + c.duration <= from) continue;
      const m = media.get(c.mediaId);
      if (m && !emptySlot(m) && m.hasAudio && keep(m)) return m;
    }
  }
  return undefined;
}

/** A music file (not a video's own sound: the search analyses only these on its own). */
const isMusic = (m: MediaAsset): boolean => m.kind === 'audio';

/**
 * What to say about the beat an effect gets from the music over a stretch of the timeline:
 * `info` is musicBeatStatus over [from, to) (an effect's clip, or a clip the Dynamics window
 * works on), `pin` the file the effect follows when it is pinned to one. Null when there are
 * beats there, and for velocity where its own text says it (no beats under the clip). Each
 * text names the file it is about. The field speaks of this clip and its switch to markers,
 * the window of the clips it works on and its 'Beat from' field; velocity follows all the
 * music and never markers, so its texts give no such advice. A video's own sound that was
 * never analysed is blamed only when no music file is on the timeline (or the effect follows
 * that video): otherwise the text says what the music gives there.
 */
export function beatStatusText(t: Translate, p: Project, info: MusicBeat, place: BeatPlace, from = -Infinity, to = Infinity, pin?: string): string | null {
  const name = info.media?.name ?? '';
  const min = MAX_ANALYSIS / 60;
  switch (info.status) {
    case 'ok':
      return null;
    case 'searching':
      return t('beat.searching', { name });
    case 'unreadable':
      // The status keeps why (MusicBeat.problem), not words: they are made here, in the language of now.
      return t('beat.unreadable', { name, reason: t(PROBLEM_TEXT[info.problem ?? 'unreadable']) });
    case 'pastAnalysis':
      return place === 'field' ? t('beat.pastHere', { name, min }) : place === 'velocity' ? t('dyn.velocityNoBeatPast', { min }) : t('beat.pastAnalysis', { min });
    case 'unsteady':
      // Analysed without any beat: there is nothing to take, steady or not.
      if (!info.media?.beats?.times.length) return t('beat.noBeatIn', { name });
      // A weak grid left out next to steady music: Find again stores it as a full one; the window can pin it instead.
      return t(place === 'live' ? 'dyn.noSteadyBeat' : 'beat.noSteady', { name });
    case 'notAnalysed': {
      // A video's own sound comes before a removed beat in the order, but when music whose beat the user
      // removed plays there too, that is what to undo: the effect was meant to follow the music.
      const off = pin ? undefined : soundIn(p, from, to, (m) => !!m.beatsOff);
      if (off) return t('beat.removed', { name: off.name });
      // The effect follows that video's sound, or no music file is on the timeline at all (the video's sound
      // is all there is): its beat is found when asked for.
      if (pin || !soundIn(p, -Infinity, Infinity, isMusic)) return t('beat.videoSound', { name });
      // Music files are on the timeline: the music is most likely one of them, and the video's sound a camera's
      // (speech, noise: finding its beat would add stray hits to all the music). So the text says what the music
      // gives here, as for 'outside'; where no music plays, the video's own sound comes as an "if".
      const here = soundIn(p, from, to, isMusic);
      const text = place === 'field' ? (here ? t('beat.beatsElsewhere', { name: here.name }) : t('beat.noMusicHere')) : place === 'live' ? t('dyn.noBeatsHere') : t('dyn.velocityNone');
      return here ? text : `${text} ${t('beat.videoSoundIf', { name })}`;
    }
    case 'off':
      return t('beat.removed', { name });
    case 'outside':
      if (place === 'velocity') return null;
      if (place === 'live') return t('dyn.noBeatsHere');
      // The music plays under the clip, but none of its beats falls in that part (a quiet intro) ...
      if (info.media && soundIn(p, from, to, (m) => m.id === info.media?.id)) return t('beat.beatsElsewhere', { name });
      // ... or it does not play there at all.
      return pin ? t('beat.pinNotHere', { name }) : t('beat.noMusicHere');
    case 'noMusic':
      return place === 'field' ? t('beat.needMusic') : place === 'live' ? t('dyn.noMusicBeat') : null;
  }
}

const STEPS = 8;
const PRESETS: { label: 'beat.every1' | 'beat.every2' | 'beat.every4'; pattern: number[] }[] = [
  { label: 'beat.every1', pattern: [1] },
  { label: 'beat.every2', pattern: [1, 0] },
  { label: 'beat.every4', pattern: [1, 0, 0, 0] },
];

/** A pattern as eight steps (shorter ones repeat). */
function steps(pattern: number[]): number[] {
  return Array.from({ length: STEPS }, (_, i) => (pattern[i % pattern.length] ? 1 : 0));
}

/** The shortest pattern that says the same as the eight steps. */
function shortest(s: number[]): number[] {
  for (const n of [1, 2, 4]) if (s.every((v, i) => v === s[i % n])) return s.slice(0, n);
  return s;
}

/**
 * Which beats an effect on the beat counts, and whether it follows the music
 * (all of it, or one file) or the markers. `clip`: the clip the effect is on;
 * the field tells what the music gives over it (over the whole timeline without one).
 */
export function EffectBeatField({ beat, onChange, clip }: { beat: EffectBeat | undefined; onChange: (b: EffectBeat | undefined) => void; clip?: Clip }) {
  const t = useT();
  const project = useEditor((s) => s.project);
  // Changes when an analysis starts or ends: the status below reads its results.
  const rev = useBeatScan((s) => s.rev);
  const pattern = patternOf(beat);
  const cells = steps(pattern);
  const markers = !!beat?.markers;
  /** `media`: the file to follow; undefined keeps the one it follows now, null or '' follows all music. */
  const put = (p: number[], viaMarkers: boolean, media?: string | null) => {
    const short = shortest(p.some((x) => x) ? p : [1]);
    onChange(makeEffectBeat(short, viaMarkers, media === undefined ? beat?.media : media || undefined));
  };
  const same = (a: number[], b: number[]) => steps(a).join('') === steps(b).join('');
  // Music whose beat the user removed is not offered: the effect would never hit on it. Music analysed
  // without any beat comes after the rest (foundNoBeat: known from this session's analyses, hence rev).
  const sources = useMemo(() => {
    const media = mediaMap(project);
    return beatSources(project, foundNoBeat).filter((c) => !media.get(c.mediaId!)?.beatsOff);
  }, [project, rev]);
  // The file it follows: a pin counts only while a clip of that file carries sound on the timeline.
  const followed = !markers && beat?.media && soundOnTimeline(project, beat.media) ? beat.media : '';
  const followedName = followed && !sources.some((c) => c.mediaId === followed) ? (project.media.find((m) => m.id === followed)?.name ?? followed) : null;
  // Read failures and missing files of this session count too (the runtime).
  const runtime = useEditor((s) => s.runtime);
  // The stretch the effect plays over: its clip.
  const from = clip ? clip.start : -Infinity;
  const to = clip ? clip.start + clip.duration : Infinity;
  // The status holds no words (a read problem is kept as its kind), so it does not depend on the language: the
  // text below is made on every render, and a language switch (useT) words it anew.
  const info = useMemo(
    () => (markers ? null : musicBeatStatus(project, runtime, beat?.media, Number.isFinite(from) ? { start: from, end: to } : undefined)),
    [project, runtime, beat?.media, markers, rev, from, to],
  );
  let warn: string | null = null;
  if (markers) {
    if (project.markers.length === 0) warn = t('beat.needMarkers');
  } else if (info) warn = beatStatusText(t, project, info, 'field', from, to, followed || undefined);
  return (
    <div className="beat-field">
      <div className="beat-row">
        <span className="field-label">{t('beat.pattern')}</span>
        <div className="beat-steps" title={t('beat.patternTip')}>
          {cells.map((on, i) => (
            <button
              key={i}
              className={`beat-step ${on ? 'on' : ''} ${i % 4 === 0 ? 'bar' : ''}`}
              onClick={() => {
                const next = [...cells];
                next[i] = on ? 0 : 1;
                put(next, markers);
              }}
            />
          ))}
        </div>
      </div>
      <div className="seg">
        {PRESETS.map((x) => (
          <button key={x.label} className={same(pattern, x.pattern) ? 'active' : ''} onClick={() => put(x.pattern, markers)}>
            {t(x.label)}
          </button>
        ))}
      </div>
      <div className="beat-row">
        <span className="field-label">{t('beat.source')}</span>
        <div className="seg">
          <button className={!markers ? 'active' : ''} onClick={() => put(pattern, false)}>
            {t('beat.srcMusic')}
          </button>
          <button className={markers ? 'active' : ''} onClick={() => put(pattern, true)}>
            {t('beat.srcMarkers')}
          </button>
        </div>
      </div>
      {!markers && (sources.length > 1 || followed) && (
        <div className="beat-row">
          <span className="field-label">{t('beat.musicFile')}</span>
          <select
            className="select"
            style={{ flex: 1 }}
            value={followed}
            onChange={(e) => {
              const id = e.target.value;
              put(pattern, false, id || null);
              // Picked by name: its beats count even when they are not steady.
              if (id) gridFor(id).catch((err) => toast(errText(err), 'error'));
            }}
          >
            <option value="">{t('beat.allMusic')}</option>
            {sources.map((c) => (
              <option key={c.id} value={c.mediaId ?? ''}>
                {c.name}
              </option>
            ))}
            {followedName !== null && <option value={followed}>{followedName}</option>}
          </select>
        </div>
      )}
      {warn && <span className="beat-warn">{warn}</span>}
    </div>
  );
}
