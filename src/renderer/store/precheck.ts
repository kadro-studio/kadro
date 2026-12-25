// Pre-export check (batch B, B1b; design-b1b.md): runs its parts on what the export would contain and gathers the
// findings. Advice only: nothing here changes the project, the settings or the export.
import type { ExportFormat, SoundCheck } from '../../shared/api';
import { api } from '../api';
import { layerBox } from '../core/geometry';
import { clipEnd, mediaMap, projectDuration, uid } from '../core/project';
import {
  barsFinding,
  blackFinding,
  hexRgb,
  isPicture,
  lengthFinding,
  lookAtStill,
  loudnessFinding,
  movingAt,
  PC,
  PRESET_LIMITS,
  silenceFinding,
  zonesHit,
  type Finding,
  type StillLook,
  type ZoneId,
} from '../core/precheck';
import { fileNameOf, PROBLEM_TEXT, soundBroke, soundStops, WORKER_STOPPED, type ReadStop } from '../core/readProblem';
import { audioPlan, resolveScene, trimAudioPlan } from '../core/scene';
import type { Clip, Project } from '../core/types';
import { AUDIO_ONLY, errorText, renderStills, type CancelToken, type ReadFailure } from '../engine/exporter';
import { loadProjectFonts } from '../engine/fonts';
import { measureText } from '../engine/text';
import { t as i18n } from '../i18n';
import { useEditor } from './editor';
import { readFailReason } from './readFail';
import { isVertical916, ZONES } from './safezones';

export interface PrecheckOptions {
  /** The export preset chosen ('' = custom settings): its length limit, if one is known. */
  presetId: string;
  format: ExportFormat;
  /** Only this part of the timeline (seconds), as the export's range. */
  range?: { start: number; end: number };
}

export interface PrecheckResult {
  findings: Finding[];
  /** Parts that could not run, with what they said (the others still count). */
  errors: string[];
  /** How long the check took (ms). */
  ms: number;
}

let limits: Record<string, number> = { ...PRESET_LIMITS };
/** Test hook (__vr): length limits (s) by preset id in place of PRESET_LIMITS (none is known yet); null restores them. */
export function setPrecheckLimits(next: Record<string, number> | null): void {
  limits = next ? { ...next } : { ...PRESET_LIMITS };
}

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

const unread = (s: ReadStop): Finding => ({ kind: 'unread', what: s.what, name: s.name, at: s.at, broke: !!s.broke });

/**
 * The sound pass in the main process: the export's own mix. A clip on a speed curve whose file broke off is named
 * (its reading goes through the same code); when its decoder crashed there is no mix, and nothing else to tell.
 */
async function hear(project: Project, start: number, end: number, taskId: string): Promise<Finding[]> {
  const audio = trimAudioPlan(audioPlan(project, mediaMap(project)), start, end);
  let s: SoundCheck;
  try {
    s = await api.soundCheck({ audio, duration: end - start }, taskId);
  } catch (e) {
    const cut = e instanceof Error ? soundBroke(e.message) : null;
    if (!cut) throw e;
    // The file went while its sound was read: named in words, which precheckFailText passes on as they are (`failure`).
    if (cut.gone) {
      const failure: ReadFailure = { what: 'sound', name: fileNameOf(cut.path, project.media), problem: 'notFound' };
      throw Object.assign(new Error(i18n('export.soundFailed', { name: failure.name, reason: i18n(PROBLEM_TEXT[failure.problem]) })), { failure });
    }
    console.warn(`Kadro: pre-export check: ${(e as Error).message}`);
    return [unread({ what: 'sound', name: fileNameOf(cut.path, project.media), at: start + cut.at, broke: true })];
  }
  return [...soundStops(s.cuts, start, project.media).map(unread), silenceFinding(s.lead, end - start), loudnessFinding(s.lufs)].filter((f): f is Finding => !!f);
}

/**
 * Black at the start and bars: small stills of the start (every 0.1 s until one is not black) and across the range.
 * A still taken while a clip is moving (movingAt: an entrance that zooms or slides in leaves the background around the
 * picture) is not looked at for bars: the start goes on to its next still at rest, a still of the spread is left out.
 * Nor is a still with no picture (isPicture) on screen: around a title alone on the background there are no bars.
 * A still in which a clip only holds its last picture, as the reading of its file broke off, is not judged at all: the
 * file is named instead, with the time from which it cannot be read.
 */
async function look(project: Project, start: number, end: number, token: CancelToken): Promise<Finding[]> {
  const { width: W, height: H, background } = project.settings;
  const k = PC.stillLong / Math.max(W, H);
  const size = { width: even(W * k), height: even(H * k) };
  const bg = hexRgb(background);
  const duration = end - start;
  const first: number[] = [];
  for (let i = 0; i * PC.stillStep < Math.min(PC.blackWindow, duration) - 1e-6; i++) first.push(start + i * PC.stillStep);
  const spread = PC.spread.map((f) => start + f * duration);
  const flags: boolean[] = [];
  const looks: { t: number; look: StillLook }[] = [];
  const runtime = useEditor.getState().runtime;
  const media = mediaMap(project);
  const moving = (t: number) => movingAt(project, t, media);
  const picture = (t: number) => resolveScene(project, t, media).some((p) => isPicture(p.clip));
  // A dark still with something lit in it shows a title, unless a video clip is on screen (its own picture is black) and
  // all that is drawn over it stays for nearly the whole export: a watermark or a logo. The scene lists its clips from
  // the bottom up: what lies under the video is not over it, and an adjustment layer draws nothing of its own.
  const stays = (c: Clip) => Math.min(end, clipEnd(c)) - Math.max(start, c.start) >= PC.overlayStay * duration - 1e-6;
  const underOverlay = (t: number) => {
    const clips = resolveScene(project, t, media).map((p) => p.clip);
    const video = clips.findIndex((c) => c.type === 'video');
    const over = clips.slice(video + 1).filter((c) => c.type !== 'video' && c.type !== 'adjustment');
    return video >= 0 && over.length > 0 && over.every(stays);
  };
  let lit = false;
  const stops: Finding[] = [];
  await renderStills(
    project,
    runtime,
    size,
    [first, spread],
    (group, t, rgba, stopped) => {
      // The start's later stills would hold the same picture.
      if (stopped) return group === 0;
      const l = lookAtStill(rgba, size.width, size.height, true, bg);
      if (group === 0 && !lit) {
        const black = l.black || (l.dark && underOverlay(t));
        flags.push(black);
        if (black) return false;
        lit = true;
      }
      // The start's group ends with its first still that is not black and at rest, which is looked at for bars too
      // (or at once, when none of its later stills is at rest).
      if (moving(t)) return group === 0 && !first.some((u) => u > t && !moving(u));
      if (picture(t)) looks.push({ t, look: l });
      return group === 0;
    },
    token,
    (s) => stops.push(unread(s)),
    end,
  );
  // Only music, or every picture hidden: nothing draws from the first moment to the last.
  const empty = !project.tracks.some((tr) => tr.kind === 'video' && !tr.hidden && tr.clips.some((c) => c.type !== 'adjustment' && c.start < end && clipEnd(c) > start));
  return [...stops, blackFinding(flags, duration, empty), barsFinding(looks)].filter((f): f is Finding => !!f);
}

/** Text in covered safe zones (9:16 only): each text clip in the range, at its middle, as the preview places it. */
function textInZones(project: Project, start: number, end: number): Finding | null {
  const { width: W, height: H } = project.settings;
  if (!isVertical916(W, H)) return null;
  const media = mediaMap(project);
  const texts = project.tracks
    .filter((tr) => tr.kind === 'video' && !tr.hidden)
    .flatMap((tr) => tr.clips.filter((c) => c.type === 'text' && c.text))
    .sort((a, b) => a.start - b.start);
  let count = 0;
  let first: { text: string; at: number } | null = null;
  const hit = new Set<ZoneId>();
  for (const c of texts) {
    const a = Math.max(start, c.start);
    const b = Math.min(end, clipEnd(c));
    if (b - a <= 1e-3) continue;
    const t = (a + b) / 2;
    const plan = resolveScene(project, t, media).find((p) => p.clip.id === c.id);
    if (!plan || plan.opacity <= 0.01) continue;
    const platforms = zonesHit(layerBox(plan, measureText(c.text!), W, H), W, H, ZONES);
    if (!platforms.length) continue;
    count++;
    for (const p of platforms) hit.add(p);
    first ??= { text: c.text!.content.replace(/\s+/g, ' ').trim(), at: t };
  }
  if (!count || !first) return null;
  return { kind: 'zone', count, text: first.text, at: first.at, platforms: (['tiktok', 'reels', 'shorts'] as ZoneId[]).filter((p) => hit.has(p)) };
}

const ORDER: Finding['kind'][] = ['unread', 'silence', 'black', 'bars', 'length', 'loudness', 'zone'];

/**
 * What a part of the check that failed is told with, in words: "file not found", "the file is damaged or cannot be
 * opened" (store/readFail.ts; what ffmpeg or the main process said goes to the console), or the words of a code of the
 * main process that has its own (engine/exporter.ts errorText).
 */
export function precheckFailText(e: unknown): string {
  const said = e instanceof Error ? e.message : String(e);
  // In words already: a picture the export's own code could not read (its error names the file: engine/exporter.ts
  // FileFailed) and a media worker that stopped (engine/mediaWorker.ts; no file is to blame).
  if (e instanceof Error && (e.name === WORKER_STOPPED || 'failure' in e || said.includes(i18n('export.decoderStopped')))) return said;
  const reason = readFailReason(e, 'pre-export check');
  const code = /KADRO_[A-Z_]+/.exec(said)?.[0];
  const words = code ? errorText(code) : '';
  return words && words !== code ? words : reason;
}

/**
 * Runs the check on the open project. Null when cancelled (token.cancelled, or api.cancelTask(taskId) for the sound
 * pass; cancelPrecheck does both). The sound and the picture are analysed at once.
 */
export async function runPrecheck(o: PrecheckOptions, token: CancelToken = { cancelled: false }, taskId: string = uid()): Promise<PrecheckResult | null> {
  const began = performance.now();
  const project = useEditor.getState().project;
  const end0 = projectDuration(project);
  const start = Math.max(0, o.range?.start ?? 0);
  const end = Math.min(end0, o.range?.end ?? end0);
  const duration = end - start;
  if (duration <= 0) return { findings: [], errors: [], ms: 0 };
  const findings: Finding[] = [];
  const errors: string[] = [];
  const picture = !AUDIO_ONLY.includes(o.format);
  const sound = o.format !== 'gif';
  const parts: Promise<void>[] = [];
  const guard = (work: Promise<void>) =>
    parts.push(
      work.catch((e: unknown) => {
        // Only this run's own cancel drops an error (its result is thrown away below): a failure whose text happens to
        // hold "cancel" (a folder's name, the system's ECANCELED) is a failure.
        if (!token.cancelled) errors.push(precheckFailText(e));
      }),
    );
  if (sound) {
    guard(hear(project, start, end, taskId).then((fs) => void findings.push(...fs)));
  }
  if (picture) guard(look(project, start, end, token).then((fs) => void findings.push(...fs)));
  const length = lengthFinding(duration, limits[o.presetId]);
  if (length) findings.push(length);
  // Text is measured in its own font, as the export draws it (never in a fallback).
  if (picture) {
    guard(
      loadProjectFonts(project).then(() => {
        const zone = textInZones(project, start, end);
        if (zone) findings.push(zone);
      }),
    );
  }
  await Promise.all(parts);
  if (token.cancelled) return null;
  findings.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
  return { findings, errors, ms: Math.round(performance.now() - began) };
}

/** A check under way: `done` settles with its result (null when cancelled). */
export interface PrecheckRun {
  done: Promise<PrecheckResult | null>;
  cancel(): void;
}

/** Starts the check; cancel() stops its picture part at the next still and kills its sound pass. */
export function startPrecheck(o: PrecheckOptions): PrecheckRun {
  const token: CancelToken = { cancelled: false };
  const taskId = uid();
  return {
    done: runPrecheck(o, token, taskId),
    cancel() {
      if (token.cancelled) return;
      token.cancelled = true;
      void api.cancelTask(taskId).catch(() => undefined);
    },
  };
}
