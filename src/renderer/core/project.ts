import { hasCurve, readCurve, speedAt } from './speed';
import { MAX_BEATS, thinBeats } from './rhythm';
import { eqGain, fadeCurveOf } from '../../shared/api';
import type {
  Adjust,
  AudioFx,
  BeatGrid,
  ChromaKey,
  ClipLoop,
  ClipMask,
  ColorWheels,
  ShapeKind,
  ShapeStyle,
  Clip,
  ClipType,
  Crop,
  EffectBeat,
  Keyframe,
  MediaAsset,
  Project,
  SmoothSource,
  TextStyle,
  Track,
  TrackKind,
  Transform,
} from './types';

export function uid(): string {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

export const DEFAULT_IMAGE_DURATION = 5;
export const DEFAULT_TEXT_DURATION = 5;

export function defaultTransform(): Transform {
  return { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1, flipH: false, flipV: false, stretchX: 1, stretchY: 1 };
}

export function defaultCrop(): Crop {
  return { left: 0, top: 0, right: 0, bottom: 0 };
}

export function defaultAdjust(): Adjust {
  return {
    exposure: 0,
    brightness: 0,
    contrast: 0,
    saturation: 0,
    temperature: 0,
    tint: 0,
    hue: 0,
    highlights: 0,
    shadows: 0,
    vignette: 0,
    blur: 0,
    sharpen: 0,
  };
}

export function defaultWheels(): ColorWheels {
  return { lift: { x: 0, y: 0, l: 0 }, gamma: { x: 0, y: 0, l: 0 }, gain: { x: 0, y: 0, l: 0 } };
}

export function defaultShape(kind: ShapeKind = 'rect'): ShapeStyle {
  const square = ['ellipse', 'star', 'triangle', 'heart', 'burst', 'hexagon', 'ring', 'check', 'cross'].includes(kind);
  return {
    kind,
    width: kind === 'line' || kind === 'arrow' ? 600 : square ? 400 : 640,
    height: kind === 'line' ? 12 : kind === 'arrow' ? 160 : kind === 'pill' ? 160 : square ? 400 : 360,
    fill: '#4d8dff',
    fillOpacity: 100,
    stroke: '#ffffff',
    strokeWidth: 0,
    radius: kind === 'bubble' ? 40 : 0,
  };
}

export function defaultMask(): ClipMask {
  return { shape: 'none', x: 0.5, y: 0.5, width: 0.6, height: 0.6, rotation: 0, feather: 0.05, invert: false };
}

export function defaultAudioFx(): AudioFx {
  return { low: 0, mid: 0, high: 0, compressor: false };
}

export function defaultChroma(): ChromaKey {
  return { enabled: false, color: '#00ff00', similarity: 40, smoothness: 10, spill: 50 };
}

export function defaultTextStyle(): TextStyle {
  return {
    content: 'Text',
    fontFamily: 'Montserrat Variable',
    fontSize: 96,
    bold: true,
    weight: 700,
    italic: false,
    color: '#ffffff',
    align: 'center',
    lineHeight: 1.2,
    letterSpacing: 0,
    strokeColor: '#000000',
    strokeWidth: 0,
    shadowColor: '#000000',
    shadowBlur: 0,
    shadowX: 0,
    shadowY: 0,
    background: '#000000',
    backgroundOpacity: 0,
    backgroundPadding: 24,
    backgroundRadius: 12,
  };
}

export function makeClip(type: ClipType, partial: Partial<Clip> = {}): Clip {
  return {
    id: uid(),
    type,
    name: type,
    start: 0,
    duration: DEFAULT_IMAGE_DURATION,
    mediaId: null,
    in: 0,
    speed: 1,
    transform: defaultTransform(),
    crop: defaultCrop(),
    adjust: defaultAdjust(),
    wheels: defaultWheels(),
    filter: { id: 'none', amount: 100 },
    effects: [],
    mask: defaultMask(),
    lut: null,
    curves: null,
    hsl: null,
    chroma: defaultChroma(),
    blend: 'normal',
    animIn: { type: 'none', duration: 0.5 },
    animOut: { type: 'none', duration: 0.5 },
    transition: { type: 'none', duration: 0.6 },
    keyframes: {},
    volume: 1,
    fadeIn: 0,
    fadeOut: 0,
    muted: false,
    audioFx: defaultAudioFx(),
    text: null,
    shape: null,
    overlay: null,
    color: '#1e88e5',
    bgFill: 'none',
    bgColor: '#000000',
    bgBlur: 60,
    ...partial,
  };
}

export function makeTrack(kind: TrackKind, name: string): Track {
  return { id: uid(), kind, name, muted: false, hidden: false, locked: false, volume: 1, clips: [] };
}

export function createProject(name = 'Untitled'): Project {
  return {
    version: 1,
    name,
    settings: { width: 1920, height: 1080, fps: 30, background: '#000000' },
    media: [],
    tracks: [makeTrack('video', 'V1'), makeTrack('video', 'V2'), makeTrack('audio', 'A1'), makeTrack('audio', 'A2')],
    markers: [],
    // The keys normalizeProject writes, in its order, so a new project's first save is what saving it
    // again after opening it writes (saveProject puts the mods it uses in fx).
    fx: [],
    markIn: null,
    markOut: null,
  };
}

export function clipEnd(c: Clip): number {
  return c.start + c.duration;
}

export function isVisual(c: Clip): boolean {
  return c.type !== 'audio';
}

export function hasMedia(c: Clip): boolean {
  return c.type === 'video' || c.type === 'audio' || c.type === 'image';
}

/** Whether the clip's media has a time axis (trimming is bounded by source length). */
export function isTimeBased(c: Clip): boolean {
  return c.type === 'video' || c.type === 'audio';
}

export function projectDuration(p: Project): number {
  let end = 0;
  for (const t of p.tracks) for (const c of t.clips) end = Math.max(end, clipEnd(c));
  return end;
}

/** A template slot that still waits for the user's file. */
export function emptySlot(m: MediaAsset | undefined): boolean {
  return !!m?.slot && !m.path;
}

export function mediaMap(p: Project): Map<string, MediaAsset> {
  return new Map(p.media.map((m) => [m.id, m]));
}

export function findClip(p: Project, id: string): { clip: Clip; track: Track; index: number } | null {
  for (const track of p.tracks) {
    const index = track.clips.findIndex((c) => c.id === id);
    if (index >= 0) return { clip: track.clips[index], track, index };
  }
  return null;
}

export function findTrack(p: Project, id: string): Track | null {
  return p.tracks.find((t) => t.id === id) ?? null;
}

export function tracksOfKind(p: Project, kind: TrackKind): Track[] {
  return p.tracks.filter((t) => t.kind === kind);
}

/** Order in which tracks are shown top-to-bottom in the timeline. */
export function displayTracks(p: Project): Track[] {
  return [...tracksOfKind(p, 'video').reverse(), ...tracksOfKind(p, 'audio')];
}

/** Longest timeline length the clip may have given its source media. */
export function maxClipDuration(c: Clip, media: MediaAsset | undefined): number {
  if (!isTimeBased(c) || !media || !(media.duration > 0)) return Infinity;
  if (!hasCurve(c)) return Math.max(0, (media.duration - c.in) / c.speed);
  // With a speed curve the rest of the source plays at the clip's last speed.
  const left = media.duration - c.in - c.duration * c.speed;
  return Math.max(0, c.duration + left / speedAt(c, c.duration));
}

export function clipAtTime(track: Track, t: number): Clip | null {
  for (const c of track.clips) {
    if (t >= c.start && t < clipEnd(c)) return c;
  }
  return null;
}

/** Previous clip ending exactly where `clip` starts (within half a frame). */
export function adjacentBefore(track: Track, clip: Clip, fps: number): Clip | null {
  const tol = 0.5 / fps;
  for (const c of track.clips) {
    if (c.id !== clip.id && Math.abs(clipEnd(c) - clip.start) <= tol) return c;
  }
  return null;
}

export function adjacentAfter(track: Track, clip: Clip, fps: number): Clip | null {
  const tol = 0.5 / fps;
  for (const c of track.clips) {
    if (c.id !== clip.id && Math.abs(c.start - clipEnd(clip)) <= tol) return c;
  }
  return null;
}

export function sortClips(track: Track): void {
  track.clips.sort((a, b) => a.start - b.start);
}

/** Next free track name like "V3". */
export function nextTrackName(p: Project, kind: TrackKind): string {
  const prefix = kind === 'video' ? 'V' : 'A';
  let n = 1;
  const names = new Set(p.tracks.map((t) => t.name));
  while (names.has(`${prefix}${n}`)) n++;
  return `${prefix}${n}`;
}

/** A beat grid read from a file, or undefined when it is not one. */
function cleanGrid(raw: unknown): BeatGrid | undefined {
  const g = raw as Partial<BeatGrid> | null;
  if (!g || typeof g !== 'object' || !Array.isArray(g.times)) return undefined;
  let times = g.times.filter((x) => typeof x === 'number' && Number.isFinite(x) && x >= 0).sort((a, b) => a - b);
  // Absurd sizes only (an hour of music at 200 BPM has 12 000 beats): thinned to beats MIN_BEAT_GAP apart.
  if (times.length > MAX_BEATS) times = thinBeats(times);
  if (times.length === 0) return undefined;
  const bpm = typeof g.bpm === 'number' && Number.isFinite(g.bpm) ? g.bpm : 0;
  // The mark of a grid whose rhythm is not steady is kept only as `true` (older files have none).
  return g.weak === true ? { bpm, times, weak: true } : { bpm, times };
}

/** How an effect counts the beat, read from a file. */
function cleanEffectBeat(raw: unknown): EffectBeat | undefined {
  const b = raw as Partial<EffectBeat> | null;
  if (!b || typeof b !== 'object') return undefined;
  const out: EffectBeat = {};
  if (Array.isArray(b.pattern) && b.pattern.length > 0 && b.pattern.length <= 64) out.pattern = b.pattern.map((x) => (x ? 1 : 0));
  // Markers, or the one music file it follows (a media id: in a template the slot's id).
  if (b.markers === true) out.markers = true;
  else if (typeof b.media === 'string' && b.media) out.media = b.media;
  return out.pattern || out.markers || out.media ? out : undefined;
}

/** A loop animation read from a file, with every number it needs; undefined when there is none. */
function cleanLoop(raw: unknown): ClipLoop | undefined {
  const l = raw as Partial<ClipLoop> | null;
  if (!l || typeof l !== 'object' || typeof l.type !== 'string' || !l.type || l.type === 'none') return undefined;
  const num = (v: unknown, fallback: number, lo: number, hi: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback);
  return { type: l.type, duration: num(l.duration, 1, 0.05, 60), amount: num(l.amount, 1, 0, 3), ...(l.beat === true ? { beat: true } : {}) };
}

/** Motion blur read from a file: a part of a frame, at most two frames (the longest shutter drawn); undefined for none. */
function cleanShutter(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.min(2, raw) : undefined;
}

/** Frames factor of a smooth slow-motion copy read from a file: more than 1, at most 256; undefined for none. */
function cleanSmooth(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 1 ? Math.min(256, raw) : undefined;
}

/**
 * A media entry with the source of its smooth slow-motion copy (MediaAsset.smoothOf) read from a file:
 * kept as it is when it names a media, a start of at least 0 and more than 1 frame per frame of it
 * (other fields in it are dropped); the whole field is dropped otherwise.
 */
function withSmoothSource(m: MediaAsset): MediaAsset {
  if (m.smoothOf === undefined) return m;
  const s = m.smoothOf as Partial<SmoothSource> | null;
  const ok =
    !!s && typeof s === 'object' && typeof s.media === 'string' && !!s.media &&
    typeof s.from === 'number' && Number.isFinite(s.from) && s.from >= 0 &&
    typeof s.k === 'number' && Number.isFinite(s.k) && s.k > 1;
  if (ok) return Object.keys(s).length === 3 ? m : { ...m, smoothOf: { media: s.media!, from: s.from!, k: s.k! } };
  const { smoothOf: _bad, ...rest } = m;
  return rest;
}

/**
 * Keyframes read from a file. A time that is not a finite number (NaN is saved as null) is read as 0,
 * as 0.4.1 drew it (its comparisons and subtraction took null for 0): the key keeps its place in its
 * list and nothing is sorted. Entries that are not keyframes at all (null, numbers) are left out.
 */
function cleanKeyframes(raw: unknown): Clip['keyframes'] {
  const out = { ...((raw ?? {}) as Clip['keyframes']) };
  const isKey = (k: unknown): k is Keyframe => !!k && typeof k === 'object' && !Array.isArray(k);
  const timed = (k: unknown) => isKey(k) && typeof k.t === 'number' && Number.isFinite(k.t);
  for (const prop of Object.keys(out) as (keyof Clip['keyframes'])[]) {
    const list: unknown = out[prop];
    if (!Array.isArray(list) || list.every(timed)) continue;
    out[prop] = list.filter(isKey).map((k) => (timed(k) ? k : { ...k, t: 0 }));
  }
  return out;
}

/**
 * ffmpeg reads a name such as http://…, concat:…, data:… or subfile,… as an address, not a file
 * (a single letter before ':' is a drive). A project names files only: such a media loses its
 * path and shows as missing, so the user can locate the file.
 */
const ADDRESS = /^(?:[a-z][a-z0-9+.-]+:|subfile,)/i;

function fileOnly(m: MediaAsset): MediaAsset {
  return typeof m.path === 'string' && !ADDRESS.test(m.path) ? m : { ...m, path: '' };
}

/**
 * A media entry with the file its indexed copy was made from (MediaAsset.original) read from a file: kept as it is
 * when it names a file (a non-empty string that is no address, as fileOnly decides for path); the field is dropped
 * otherwise.
 */
function withOriginal(m: MediaAsset): MediaAsset {
  if (m.original === undefined || (typeof m.original === 'string' && m.original && !ADDRESS.test(m.original))) return m;
  const { original: _bad, ...rest } = m;
  return rest;
}

/** Fills defaults into a project loaded from disk (older or hand-edited files). */
export function normalizeProject(raw: unknown): Project {
  const src = (raw ?? {}) as Partial<Project>;
  const base = createProject(src.name ?? 'Untitled');
  const settings = { ...base.settings, ...(src.settings ?? {}) };
  // Every frame of an export is counted with it and ffmpeg is given it: anything but a positive number is the default.
  if (!(typeof settings.fps === 'number' && Number.isFinite(settings.fps) && settings.fps > 0)) settings.fps = base.settings.fps;
  // A media whose address was taken away (fileOnly) stays, with path '', so the file can be located again.
  const media = (Array.isArray(src.media) ? src.media.filter((m) => m && m.id && (m.path || m.path === '' || m.slot)).map(fileOnly) : []).map((m) => {
    if (m.beats === undefined && m.beatsOff === undefined) return m;
    const { beats: _beats, beatsOff: _off, ...rest } = m;
    const grid = cleanGrid(m.beats);
    // A grid wins over the mark of a removed beat; the mark is kept only as `true`.
    if (grid) return { ...rest, beats: grid };
    return m.beatsOff === true ? { ...rest, beatsOff: true as const } : rest;
  });
  const tracks: Track[] = Array.isArray(src.tracks)
    ? src.tracks.map((t) => {
        const kind: TrackKind = t.kind === 'audio' ? 'audio' : 'video';
        const track = { ...makeTrack(kind, t.name ?? kind), ...t, kind };
        track.clips = (Array.isArray(t.clips) ? t.clips : []).map((c) => {
          const def = makeClip(c.type ?? 'video');
          // Only clips that play their source in time (video, audio) can carry a speed curve. A
          // stored one is kept as stored, so the project reads and saves back the same (readCurve).
          const curve = isTimeBased(def) ? readCurve(c.speedCurve) : undefined;
          const loop = cleanLoop(c.animLoop);
          const shutter = cleanShutter(c.motionBlur);
          const smooth = cleanSmooth(c.smoothFactor);
          // The EQ gains and fade shapes end up in ffmpeg's filter text: only numbers and known names are kept.
          const fx: Partial<AudioFx> = c.audioFx && typeof c.audioFx === 'object' && !Array.isArray(c.audioFx) ? c.audioFx : {};
          const { speedCurve: _curve, animLoop: _loop, motionBlur: _shutter, smoothFactor: _smooth, ...plain } = c;
          return {
            ...def,
            ...plain,
            ...(curve ? { speedCurve: curve } : {}),
            ...(loop ? { animLoop: loop } : {}),
            ...(shutter ? { motionBlur: shutter } : {}),
            ...(smooth ? { smoothFactor: smooth } : {}),
            // These replace the keys from `plain` where they stand; an unknown name becomes undefined (linear, not saved).
            ...(c.fadeInCurve !== undefined ? { fadeInCurve: fadeCurveOf(c.fadeInCurve) } : {}),
            ...(c.fadeOutCurve !== undefined ? { fadeOutCurve: fadeCurveOf(c.fadeOutCurve) } : {}),
            transform: { ...def.transform, ...(c.transform ?? {}) },
            crop: { ...def.crop, ...(c.crop ?? {}) },
            adjust: { ...def.adjust, ...(c.adjust ?? {}) },
            filter: { ...def.filter, ...(c.filter ?? {}) },
            chroma: { ...def.chroma, ...(c.chroma ?? {}) },
            mask: { ...def.mask, ...(c.mask ?? {}) },
            lut:
              c.lut && typeof c.lut.path === 'string'
                ? { path: c.lut.path, name: c.lut.name ?? c.lut.path, amount: typeof c.lut.amount === 'number' ? c.lut.amount : 100 }
                : null,
            audioFx: { ...def.audioFx, ...fx, low: eqGain(fx.low), mid: eqGain(fx.mid), high: eqGain(fx.high), compressor: Boolean(fx.compressor) },
            wheels: {
              lift: { ...def.wheels.lift, ...(c.wheels?.lift ?? {}) },
              gamma: { ...def.wheels.gamma, ...(c.wheels?.gamma ?? {}) },
              gain: { ...def.wheels.gain, ...(c.wheels?.gain ?? {}) },
            },
            shape: c.type === 'shape' ? { ...defaultShape(c.shape?.kind), ...(c.shape ?? {}) } : null,
            overlay: c.type === 'overlay' && c.overlay ? { id: String(c.overlay.id), params: { ...(c.overlay.params ?? {}) }, colorA: c.overlay.colorA ?? '#ffffff', colorB: c.overlay.colorB ?? '#ffffff' } : null,
            animIn: { ...def.animIn, ...(c.animIn ?? {}) },
            animOut: { ...def.animOut, ...(c.animOut ?? {}) },
            transition: { ...def.transition, ...(c.transition ?? {}) },
            keyframes: cleanKeyframes(c.keyframes),
            effects: Array.isArray(c.effects)
              ? c.effects
                  .filter((e) => e && typeof e.type === 'string')
                  .map((e) => {
                    const beat = cleanEffectBeat(e.beat);
                    return { id: e.id ?? uid(), type: e.type, enabled: e.enabled !== false, params: { ...(e.params ?? {}) }, ...(beat ? { beat } : {}) };
                  })
              : [],
            // Projects from before variable weights only stored bold.
            text: c.type === 'text' ? { ...defaultTextStyle(), ...(c.text ?? {}), weight: c.text?.weight ?? (c.text?.bold === false ? 400 : 700) } : null,
          };
        });
        sortClips(track);
        return track;
      })
    : base.tracks;
  if (!tracks.some((t) => t.kind === 'video')) tracks.unshift(makeTrack('video', 'V1'));
  if (!tracks.some((t) => t.kind === 'audio')) tracks.push(makeTrack('audio', 'A1'));
  return {
    version: 1,
    name: src.name ?? 'Untitled',
    settings,
    media: media.map(withSmoothSource).map(withOriginal),
    tracks,
    markers: Array.isArray(src.markers) ? src.markers : [],
    fx: Array.isArray(src.fx) ? src.fx : [],
    markIn: typeof src.markIn === 'number' ? src.markIn : null,
    markOut: typeof src.markOut === 'number' ? src.markOut : null,
    ...(src.autoFormat === true ? { autoFormat: true } : {}),
  };
}
