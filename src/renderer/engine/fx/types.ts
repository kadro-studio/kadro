// Shader effects and transitions. Built-ins and user mods share this format.
//
// Effect GLSL defines   vec4 effect(vec2 uv)       and may call src(uv).
// Transition GLSL defines vec4 transition(vec2 uv) and may call fromColor(uv),
// toColor(uv); `progress` (0..1) and `ratio` (width / height) are available.
// In both, uv (0,0) is the bottom-left corner, each parameter is available by
// its id, and helpers rand(vec2), luma(vec3) and PI are predefined. Effects
// also get u_size (source pixels) and u_time (seconds since the clip started;
// under motion blur the frame's own moment, unless the effect sets `moves`).
// An effect may react to the beat of the music: see BEAT_GLSL below.
// Generator GLSL defines vec4 generate(vec2 uv) and draws an animated element
// from nothing (overlays, backgrounds); it gets `time`, `ratio`, u_size and the
// element's two colours as `colorA` / `colorB`, and returns straight RGBA.

export type FxKind = 'effect' | 'transition' | 'generator';

export interface FxParam {
  id: string;
  name: string;
  nameRu?: string;
  nameUk?: string;
  min: number;
  max: number;
  default: number;
  step?: number;
}

export interface FxDef {
  id: string;
  kind: FxKind;
  name: string;
  nameRu?: string;
  description?: string;
  descriptionRu?: string;
  descriptionUk?: string;
  author?: string;
  version?: string;
  /** Licence and original page of imported definitions (e.g. Shadertoy). */
  license?: string;
  sourceUrl?: string;
  params: FxParam[];
  glsl: string;
  /** Where the definition came from (built-ins are not saved into projects). */
  source: 'builtin' | 'mod' | 'project';
  /** Generators: default blend mode, colours and panel section. */
  blend?: string;
  colors?: [string, string];
  category?: 'overlay' | 'background';
  nameUk?: string;
  /**
   * Effects only: the effect moves the picture over time (a shake, a wave, a punch
   * on the beat). With motion blur on its clip it is taken at each sample's moment
   * and asks for more samples. Without it, it is drawn once per frame at the frame's
   * moment (noise, flicker, colour, flashes), whatever the clip's motion blur.
   */
  moves?: boolean;
  /**
   * Built-ins only, with `moves`: false for parameter values (declaration order, as
   * paramValues gives them) with which the effect stands still, e.g. a prism without
   * pulse. It is then drawn once per frame, like an effect without `moves`.
   */
  movesWhen?: (values: readonly number[]) => boolean;
}

/**
 * True for an effect that moves the picture (FxDef.moves) with these parameter values
 * (see FxDef.movesWhen; without values the flag alone decides): only these are blurred
 * by a clip's motion blur.
 */
export function movesPicture(def: Pick<FxDef, 'kind' | 'moves' | 'movesWhen'> & { source?: FxDef['source'] }, values?: readonly number[]): boolean {
  if (def.kind !== 'effect' || def.moves !== true) return false;
  // A definition read from a file (a mod, a project copy) never brings a predicate of its own.
  return !values || def.source !== 'builtin' || typeof def.movesWhen !== 'function' || def.movesWhen(values);
}

export const MAX_FX_PARAMS = 8;

/**
 * What an effect shader gets when it mentions the beat. u_beat holds, for the
 * hits this effect counts (its pattern): x seconds since the last hit, y seconds
 * from that hit to the next, z the hit's number, w 1 when the project has a
 * beat at all (music with a beat grid, or markers).
 */
export const BEAT_GLSL = `
uniform vec4 u_beat;
// 1 on a hit, fading out over \`fade\` seconds. 0 while the project has no beat.
float beatHit(float fade) { return u_beat.w * exp(-5.0 * u_beat.x / max(fade, 0.001)); }
// 0..1 from one hit to the next. Without a beat: a steady \`bpm\` counted from the clip's start.
float beatPhase(float bpm) { return u_beat.w > 0.5 ? clamp(u_beat.x / max(u_beat.y, 0.001), 0.0, 1.0) : fract(u_time * bpm / 60.0); }
`;

const BEAT_NAMES = ['u_beat', 'beatHit', 'beatPhase'];

/**
 * True for effects whose shader uses the beat helpers. Shaders that happen to
 * define these names themselves (or use them as parameter ids) are left alone,
 * so nothing written before the helpers existed changes.
 */
export function usesBeat(def: Pick<FxDef, 'kind' | 'glsl' | 'params'>): boolean {
  if (def.kind !== 'effect') return false;
  if (!/\b(u_beat|beatHit|beatPhase)\b/.test(def.glsl)) return false;
  if (def.params.some((p) => BEAT_NAMES.includes(p.id))) return false;
  return !/\b(float|vec[234]|int|bool|uniform\s+\w+)\s+(u_beat|beatHit|beatPhase)\b/.test(def.glsl);
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,31}$/;
// Parameter ids that would break the code around a shader once #defined (its helpers and names;
// kd_…: the names of an effect pass with a margin, after an outline, see engine/gl.ts) or that GLSL reserves.
const RESERVED = new Set([
  'uv', 'progress', 'ratio', 'src', 'fromColor', 'toColor', 'effect', 'transition', 'rand', 'luma', 'PI',
  'half', 'sample', 'input', 'output', 'filter', 'texture', 'main', 'common', 'partition', 'active',
  'generate', 'time', 'colorA', 'colorB', 'kd_padUv', 'kd_padKeep', 'kd_padSrc', 'kd_padDst', 'kd_padPx',
]);

/** Validates an untrusted definition (mods, project files). Returns an error or null. */
export function validateFxDef(raw: unknown): string | null {
  const d = raw as Partial<FxDef> | null;
  if (!d || typeof d !== 'object') return 'not an object';
  if (typeof d.id !== 'string' || !/^[a-z0-9][a-z0-9._-]{1,63}$/i.test(d.id)) return 'invalid id';
  if (d.kind !== 'effect' && d.kind !== 'transition' && d.kind !== 'generator') return 'kind must be "effect", "transition" or "generator"';
  if (typeof d.name !== 'string' || !d.name.trim()) return 'missing name';
  if (typeof d.glsl !== 'string' || d.glsl.length > 64000) return 'missing or too large glsl';
  const fnName = d.kind === 'effect' ? 'effect' : d.kind === 'transition' ? 'transition' : 'generate';
  if (!new RegExp(`vec4\\s+${fnName}\\s*\\(\\s*vec2\\s+\\w+\\s*\\)`).test(d.glsl)) return `glsl must define vec4 ${fnName}(vec2 uv)`;
  if (/#\s*(version|extension)/.test(d.glsl)) return '#version/#extension are not allowed';
  const params = d.params ?? [];
  if (!Array.isArray(params) || params.length > MAX_FX_PARAMS) return `at most ${MAX_FX_PARAMS} params`;
  for (const p of params) {
    if (!p || typeof p.id !== 'string' || !IDENT.test(p.id) || RESERVED.has(p.id)) return `invalid param id ${p?.id}`;
    if (![p.min, p.max, p.default].every((n) => typeof n === 'number' && Number.isFinite(n)) || p.min > p.max) return `invalid range for ${p.id}`;
  }
  return null;
}

/** Display name in the current language. */
export function fxName(def: { name: string; nameRu?: string; nameUk?: string }, lang: string): string {
  if (lang === 'uk') return def.nameUk ?? def.nameRu ?? def.name;
  return lang === 'ru' && def.nameRu ? def.nameRu : def.name;
}

/** Description in the current language, falling back like fxName. */
export function fxDescription(def: { description?: string; descriptionRu?: string; descriptionUk?: string }, lang: string): string | undefined {
  if (lang === 'uk') return def.descriptionUk ?? def.descriptionRu ?? def.description;
  return lang === 'ru' && def.descriptionRu ? def.descriptionRu : def.description;
}
