// Built-in shader effects and transitions (written for this project).
import { APP_NAME } from '../../../shared/brand';
import type { FxDef, FxParam } from './types';

const p = (id: string, name: string, nameRu: string, min: number, max: number, def: number, step?: number): FxParam => ({
  id,
  name,
  nameRu,
  min,
  max,
  default: def,
  step,
});

function effect(id: string, name: string, nameRu: string, params: FxParam[], glsl: string): FxDef {
  return { id, kind: 'effect', name, nameRu, params, glsl, source: 'builtin', author: APP_NAME };
}

function transition(id: string, name: string, nameRu: string, params: FxParam[], glsl: string): FxDef {
  return { id, kind: 'transition', name, nameRu, params, glsl, source: 'builtin', author: APP_NAME };
}

const AMOUNT = p('amount', 'Amount', 'Сила', 0, 1, 0.6, 0.01);
/** Seconds a hit on the beat takes to fade. */
const FADE = p('fade', 'Fade', 'Затухание', 0.05, 1.5, 0.25, 0.01);

export const BUILTIN_EFFECTS: FxDef[] = [
  effect('fx.pixelate', 'Pixelate', 'Пикселизация', [p('size', 'Cell size', 'Размер ячейки', 2, 120, 18, 1)], `
vec4 effect(vec2 uv) {
  vec2 cell = vec2(max(1.0, size)) / u_size;
  return src((floor(uv / cell) + 0.5) * cell);
}`),

  effect('fx.rgbSplit', 'RGB split', 'RGB-сдвиг', [p('amount', 'Distance', 'Смещение', 0, 40, 8, 0.5), p('angle', 'Angle', 'Угол', 0, 360, 0, 1)], `
vec4 effect(vec2 uv) {
  float a = radians(angle);
  vec2 off = vec2(cos(a), sin(a)) * amount / u_size;
  vec4 c = src(uv);
  return vec4(src(uv + off).r, c.g, src(uv - off).b, c.a);
}`),

  effect('fx.glitch', 'Glitch', 'Глитч', [AMOUNT, p('speed', 'Speed', 'Скорость', 1, 30, 10, 1)], `
vec4 effect(vec2 uv) {
  float t = floor(u_time * speed);
  float band = floor(uv.y * 26.0);
  float r = rand(vec2(band, t));
  float shift = r > 1.0 - amount * 0.6 ? (rand(vec2(t, band + 7.0)) - 0.5) * 0.18 * amount : 0.0;
  vec2 q = vec2(fract(uv.x + shift), uv.y);
  float split = amount * 0.015 * (rand(vec2(t, 3.0)) - 0.5);
  vec4 c = src(q);
  c.r = src(q + vec2(split, 0.0)).r;
  c.b = src(q - vec2(split, 0.0)).b;
  float block = step(1.0 - amount * 0.12, rand(floor(uv * vec2(18.0, 10.0)) + t));
  c.rgb = mix(c.rgb, c.gbr, block);
  return c;
}`),

  effect('fx.grain', 'Film grain', 'Зерно', [p('amount', 'Amount', 'Сила', 0, 1, 0.35, 0.01), p('size', 'Size', 'Размер', 1, 4, 1.5, 0.1)], `
vec4 effect(vec2 uv) {
  vec4 c = src(uv);
  float n = rand(floor(uv * u_size / size) + fract(u_time * 13.7)) - 0.5;
  c.rgb += n * amount * 0.5;
  return c;
}`),

  effect('fx.oldFilm', 'Old film', 'Старая плёнка', [p('amount', 'Amount', 'Сила', 0, 1, 0.75, 0.01)], `
vec4 effect(vec2 uv) {
  float t = u_time;
  vec2 jitter = vec2(0.0, (rand(vec2(floor(t * 12.0), 1.0)) - 0.5) * 0.004 * amount);
  vec4 c = src(uv + jitter);
  float l = luma(c.rgb);
  c.rgb = mix(c.rgb, l * vec3(1.07, 0.88, 0.68), 0.8 * amount);
  c.rgb += (rand(uv * u_size + fract(t)) - 0.5) * 0.18 * amount;
  c.rgb *= 1.0 + (rand(vec2(floor(t * 24.0), 9.0)) - 0.5) * 0.12 * amount;
  float sx = rand(vec2(floor(t * 8.0), 4.0));
  float scratch = smoothstep(0.0015, 0.0, abs(uv.x - sx)) * step(0.6, rand(vec2(floor(t * 8.0), 5.0)));
  c.rgb = mix(c.rgb, vec3(0.95), scratch * amount * 0.7);
  c.rgb *= 1.0 - amount * 0.6 * smoothstep(0.45, 1.0, length(uv - 0.5) * 1.3);
  return c;
}`),

  effect('fx.vhs', 'VHS', 'VHS-кассета', [p('amount', 'Amount', 'Сила', 0, 1, 0.7, 0.01)], `
vec4 effect(vec2 uv) {
  float t = u_time;
  float line = floor(uv.y * u_size.y);
  float jitter = (rand(vec2(line, floor(t * 30.0))) - 0.5) * 0.004 * amount;
  float tear = step(0.985, rand(vec2(floor(t * 5.0), 1.0))) * smoothstep(0.02, 0.0, abs(uv.y - fract(t * 0.7))) * 0.03;
  vec2 q = vec2(uv.x + jitter + tear * amount, uv.y);
  vec4 c = src(q);
  c.r = src(q + vec2(0.003 * amount, 0.0)).r;
  c.b = src(q - vec2(0.003 * amount, 0.0)).b;
  c.rgb *= 1.0 - amount * 0.18 * (0.5 + 0.5 * sin(uv.y * u_size.y * PI));
  c.rgb += (rand(uv * u_size + t) - 0.5) * 0.1 * amount;
  c.rgb = mix(c.rgb, vec3(luma(c.rgb)), 0.25 * amount);
  return c;
}`),

  effect('fx.glow', 'Glow', 'Свечение', [
    p('amount', 'Amount', 'Сила', 0, 2, 0.8, 0.01),
    p('threshold', 'Threshold', 'Порог', 0, 1, 0.6, 0.01),
    p('radius', 'Radius', 'Радиус', 1, 60, 14, 1),
  ], `
vec4 effect(vec2 uv) {
  vec4 c = src(uv);
  vec3 acc = vec3(0.0);
  for (int i = 0; i < 32; i++) {
    float fi = float(i);
    float r = sqrt((fi + 0.5) / 32.0) * radius;
    float a = fi * 2.39996;
    vec3 s = src(uv + vec2(cos(a), sin(a)) * r / u_size).rgb;
    acc += max(s - threshold, 0.0) / max(0.001, 1.0 - threshold);
  }
  c.rgb += acc / 32.0 * amount;
  return c;
}`),

  effect('fx.mirror', 'Mirror', 'Зеркало', [p('mode', 'Mode', 'Режим', 0, 3, 0, 1)], `
vec4 effect(vec2 uv) {
  int m = int(mode + 0.5);
  if (m == 0) uv.x = uv.x < 0.5 ? uv.x : 1.0 - uv.x;
  else if (m == 1) uv.x = uv.x > 0.5 ? uv.x : 1.0 - uv.x;
  else if (m == 2) uv.y = uv.y > 0.5 ? uv.y : 1.0 - uv.y;
  else uv = 0.5 - abs(uv - 0.5);
  return src(uv);
}`),

  effect('fx.kaleidoscope', 'Kaleidoscope', 'Калейдоскоп', [p('segments', 'Segments', 'Сегменты', 2, 16, 6, 1), p('rotate', 'Rotation', 'Поворот', 0, 360, 0, 1)], `
vec4 effect(vec2 uv) {
  vec2 aspect = vec2(u_size.x / u_size.y, 1.0);
  vec2 q = (uv - 0.5) * aspect;
  float r = length(q);
  float seg = 2.0 * PI / max(2.0, floor(segments));
  float a = mod(atan(q.y, q.x) + radians(rotate), seg);
  a = abs(a - seg * 0.5);
  return src(vec2(cos(a), sin(a)) * r / aspect + 0.5);
}`),

  effect('fx.fisheye', 'Fisheye', 'Рыбий глаз', [p('amount', 'Amount', 'Сила', -1, 1, 0.6, 0.01)], `
vec4 effect(vec2 uv) {
  vec2 q = uv * 2.0 - 1.0;
  q *= 1.0 + amount * (dot(q, q) - 1.0) * 0.5;
  vec2 r = q * 0.5 + 0.5;
  if (r.x < 0.0 || r.x > 1.0 || r.y < 0.0 || r.y > 1.0) return vec4(0.0);
  return src(r);
}`),

  effect('fx.swirl', 'Swirl', 'Водоворот', [p('angle', 'Angle', 'Угол', -720, 720, 180, 1), p('radius', 'Radius', 'Радиус', 0.05, 1, 0.5, 0.01)], `
vec4 effect(vec2 uv) {
  vec2 aspect = vec2(u_size.x / u_size.y, 1.0);
  vec2 q = (uv - 0.5) * aspect;
  float r = length(q);
  if (r < radius) {
    float k = (radius - r) / radius;
    float a = radians(angle) * k * k;
    q = vec2(q.x * cos(a) - q.y * sin(a), q.x * sin(a) + q.y * cos(a));
  }
  return src(q / aspect + 0.5);
}`),

  effect('fx.wave', 'Wave', 'Волна', [
    p('amplitude', 'Amplitude', 'Амплитуда', 0, 60, 12, 1),
    p('frequency', 'Frequency', 'Частота', 1, 30, 5, 0.5),
    p('speed', 'Speed', 'Скорость', 0, 10, 2, 0.1),
  ], `
vec4 effect(vec2 uv) {
  uv.x += sin(uv.y * frequency * 2.0 * PI + u_time * speed) * amplitude / u_size.x;
  return src(uv);
}`),

  effect('fx.shake', 'Camera shake', 'Тряска камеры', [p('amplitude', 'Strength', 'Сила', 0, 60, 14, 1), p('speed', 'Speed', 'Скорость', 1, 30, 12, 1)], `
vec4 effect(vec2 uv) {
  float t = u_time * speed;
  float k = floor(t);
  vec2 a = vec2(rand(vec2(k, 1.0)), rand(vec2(k, 2.0))) - 0.5;
  vec2 b = vec2(rand(vec2(k + 1.0, 1.0)), rand(vec2(k + 1.0, 2.0))) - 0.5;
  vec2 off = mix(a, b, smoothstep(0.0, 1.0, fract(t))) * 2.0 * amplitude / u_size;
  float zoom = 1.0 - 2.0 * amplitude / min(u_size.x, u_size.y);
  return src((uv - 0.5) * zoom + 0.5 + off);
}`),

  effect('fx.zoomBlur', 'Zoom blur', 'Радиальное размытие', [
    AMOUNT,
    p('cx', 'Centre X', 'Центр X', 0, 1, 0.5, 0.01),
    p('cy', 'Centre Y', 'Центр Y', 0, 1, 0.5, 0.01),
  ], `
vec4 effect(vec2 uv) {
  vec2 c = vec2(cx, cy);
  vec4 acc = vec4(0.0);
  for (int i = 0; i < 24; i++) acc += src(c + (uv - c) * (1.0 - amount * 0.25 * float(i) / 23.0));
  return acc / 24.0;
}`),

  effect('fx.posterize', 'Posterize', 'Постеризация', [p('levels', 'Levels', 'Уровни', 2, 16, 5, 1)], `
vec4 effect(vec2 uv) {
  vec4 c = src(uv);
  float n = max(2.0, floor(levels));
  return vec4(min(floor(c.rgb * n) / (n - 1.0), 1.0), c.a);
}`),

  effect('fx.sketch', 'Sketch', 'Набросок', [AMOUNT, p('strength', 'Line strength', 'Толщина линий', 0.5, 6, 2, 0.1)], `
vec4 effect(vec2 uv) {
  vec2 px = 1.0 / u_size;
  float tl = luma(src(uv + px * vec2(-1.0, 1.0)).rgb), t = luma(src(uv + px * vec2(0.0, 1.0)).rgb), tr = luma(src(uv + px * vec2(1.0, 1.0)).rgb);
  float l = luma(src(uv - px * vec2(1.0, 0.0)).rgb), r = luma(src(uv + px * vec2(1.0, 0.0)).rgb);
  float bl = luma(src(uv - px).rgb), b = luma(src(uv - px * vec2(0.0, 1.0)).rgb), br = luma(src(uv + px * vec2(1.0, -1.0)).rgb);
  float gx = -tl - 2.0 * l - bl + tr + 2.0 * r + br;
  float gy = -bl - 2.0 * b - br + tl + 2.0 * t + tr;
  float e = clamp(length(vec2(gx, gy)) * strength, 0.0, 1.0);
  vec4 c = src(uv);
  return vec4(mix(c.rgb, vec3(1.0 - e), amount), c.a);
}`),

  effect('fx.halftone', 'Halftone', 'Полутон', [
    p('size', 'Dot size', 'Размер точек', 3, 40, 10, 1),
    p('angle', 'Angle', 'Угол', 0, 90, 45, 1),
    p('color', 'Colour', 'Цвет', 0, 1, 1, 0.01),
  ], `
vec4 effect(vec2 uv) {
  float a = radians(angle);
  mat2 rot = mat2(cos(a), -sin(a), sin(a), cos(a));
  vec2 q = rot * (uv * u_size) / size;
  vec2 centre = inverse(rot) * ((floor(q) + 0.5) * size) / u_size;
  vec4 c = src(centre);
  float rad = sqrt(1.0 - luma(c.rgb)) * 0.62;
  float dotv = smoothstep(rad + 0.06, rad - 0.06, length(fract(q) - 0.5));
  return vec4(mix(vec3(1.0), mix(vec3(0.0), c.rgb, color), dotv), c.a);
}`),

  effect('fx.invert', 'Invert', 'Негатив', [p('amount', 'Amount', 'Сила', 0, 1, 1, 0.01)], `
vec4 effect(vec2 uv) {
  vec4 c = src(uv);
  return vec4(mix(c.rgb, 1.0 - c.rgb, amount), c.a);
}`),

  effect('fx.threshold', 'Threshold', 'Порог (Ч/Б)', [p('level', 'Level', 'Уровень', 0, 1, 0.5, 0.01), p('softness', 'Softness', 'Мягкость', 0, 0.5, 0.03, 0.01)], `
vec4 effect(vec2 uv) {
  vec4 c = src(uv);
  float v = smoothstep(level - softness, level + softness + 0.0001, luma(c.rgb));
  return vec4(vec3(v), c.a);
}`),

  effect('fx.emboss', 'Emboss', 'Тиснение', [p('amount', 'Amount', 'Сила', 0, 3, 1, 0.01)], `
vec4 effect(vec2 uv) {
  vec2 px = 1.0 / u_size;
  vec3 d = src(uv - px).rgb - src(uv + px).rgb;
  return vec4(vec3(0.5 + luma(d) * amount * 2.0), src(uv).a);
}`),

  effect('fx.motionBlur', 'Motion blur', 'Размытие движения', [p('amount', 'Length', 'Длина', 0, 80, 24, 1), p('angle', 'Angle', 'Угол', 0, 360, 0, 1)], `
vec4 effect(vec2 uv) {
  float a = radians(angle);
  vec2 dir = vec2(cos(a), sin(a)) * amount / u_size;
  vec4 acc = vec4(0.0);
  for (int i = 0; i < 24; i++) acc += src(uv + dir * (float(i) / 23.0 - 0.5));
  return acc / 24.0;
}`),

  effect('fx.tiltShift', 'Tilt-shift', 'Тилт-шифт', [
    p('center', 'Position', 'Положение', 0, 1, 0.5, 0.01),
    p('band', 'Focus width', 'Ширина фокуса', 0.05, 0.8, 0.25, 0.01),
    p('amount', 'Blur', 'Размытие', 0, 16, 8, 0.5),
  ], `
vec4 effect(vec2 uv) {
  float d = max(0.0, abs(uv.y - center) - band * 0.5);
  float r = clamp(d / 0.25, 0.0, 1.0) * amount;
  vec4 acc = vec4(0.0);
  float sum = 0.0;
  for (int x = -3; x <= 3; x++) {
    for (int y = -3; y <= 3; y++) {
      float w = max(0.0, 1.0 - length(vec2(x, y)) / 4.5);
      acc += src(uv + vec2(float(x), float(y)) * r / 3.0 / u_size) * w;
      sum += w;
    }
  }
  vec4 c = acc / sum;
  // A miniature looks a little more colourful.
  c.rgb = mix(vec3(luma(c.rgb)), c.rgb, 1.0 + 0.25 * clamp(amount / 8.0, 0.0, 1.0));
  return c;
}`),

  effect('fx.prism', 'Prism', 'Призма', [AMOUNT, p('pulse', 'Pulse', 'Пульсация', 0, 1, 0, 0.01), p('speed', 'Speed', 'Скорость', 0.5, 8, 2, 0.1)], `
vec4 effect(vec2 uv) {
  vec2 d = uv - 0.5;
  float k = amount * 0.035 * mix(1.0, 0.5 + 0.5 * sin(u_time * speed * 6.2831853), pulse);
  vec4 c = src(uv);
  c.r = src(0.5 + d * (1.0 + k)).r;
  c.b = src(0.5 + d * (1.0 - k)).b;
  return c;
}`),

  effect('fx.flicker', 'Flicker', 'Мерцание', [AMOUNT, p('speed', 'Speed', 'Скорость', 2, 30, 12, 1)], `
vec4 effect(vec2 uv) {
  float n = rand(vec2(floor(u_time * speed), 1.7));
  vec4 c = src(uv);
  c.rgb *= 1.0 + (n - 0.5) * amount * 1.2;
  return c;
}`),

  effect('fx.rainbow', 'Rainbow', 'Радуга', [AMOUNT, p('speed', 'Speed', 'Скорость', 0, 6, 1, 0.05)], `
vec3 hueTurn(vec3 c, float a) {
  const vec3 k = vec3(0.57735);
  float cs = cos(a);
  return c * cs + cross(k, c) * sin(a) + k * dot(k, c) * (1.0 - cs);
}
vec4 effect(vec2 uv) {
  vec4 c = src(uv);
  c.rgb = mix(c.rgb, clamp(hueTurn(c.rgb, u_time * speed * 2.0 + uv.x * 3.0), 0.0, 1.0), amount);
  return c;
}`),

  effect('fx.doubleVision', 'Double vision', 'Двоение', [AMOUNT, p('speed', 'Speed', 'Скорость', 0, 10, 3, 0.1)], `
vec4 effect(vec2 uv) {
  vec2 off = vec2(sin(u_time * speed), cos(u_time * speed * 0.7)) * amount * 30.0 / u_size;
  return mix(src(uv), src(uv + off), 0.45);
}`),

  effect('fx.outline', 'Outline', 'Обводка', [
    p('width', 'Width', 'Толщина', 0, 4, 0.8, 0.05),
    p('hue', 'Colour', 'Цвет', 0, 360, 0, 1),
    p('white', 'Whiteness', 'Белизна', 0, 1, 1, 0.01),
    p('soft', 'Softness', 'Мягкость', 0, 1, 0.15, 0.01),
  ], `
vec3 hueColor(float h) {
  return clamp(abs(mod(h / 60.0 + vec3(0.0, 4.0, 2.0), 6.0) - 3.0) - 1.0, 0.0, 1.0);
}
vec4 effect(vec2 uv) {
  // A line around whatever is not transparent: a cut-out person, a sticker, a title.
  vec4 c = src(uv);
  vec2 r = vec2(1.0, u_size.x / u_size.y) * width * 0.01;
  float hit = 0.0;
  float sum = 0.0;
  for (int i = 0; i < 20; i++) {
    float ang = float(i) * 0.314159;
    vec2 d = vec2(cos(ang), sin(ang)) * r;
    float far = src(uv + d).a;
    float near = src(uv + d * 0.5).a;
    hit = max(hit, max(far, near));
    sum += far + near;
  }
  float a = clamp(mix(hit, sum / 40.0 * 2.2, soft), 0.0, 1.0);
  vec3 line = mix(hueColor(hue), vec3(1.0), white);
  float alpha = c.a + a * (1.0 - c.a);
  if (alpha < 0.0005) return vec4(0.0);
  return vec4((c.rgb * c.a + line * a * (1.0 - c.a)) / alpha, alpha);
}`),

  // Effects on the beat. They hit on the beats of the music on the timeline (or
  // on markers) through beatHit(), so they stay in time wherever the clip is
  // moved. Sizes are fractions of the picture, never pixels: the preview and an
  // export of another size must look the same.
  effect('fx.beatFlash', 'Beat flash', 'Вспышка в бит', [
    p('amount', 'Strength', 'Сила', 0, 1, 0.7, 0.01),
    FADE,
    p('tone', 'Tone: dark to light', 'Тон: тёмный — светлый', -1, 1, 1, 0.01),
  ], `
vec4 effect(vec2 uv) {
  vec4 c = src(uv);
  c.rgb = mix(c.rgb, vec3(step(0.0, tone)), beatHit(fade) * amount * abs(tone));
  return c;
}`),

  effect('fx.beatZoom', 'Beat punch', 'Удар зумом в бит', [p('amount', 'Strength', 'Сила', 0, 0.6, 0.14, 0.01), p('fade', 'Fade', 'Затухание', 0.05, 1.5, 0.3, 0.01)], `
vec4 effect(vec2 uv) {
  return src(0.5 + (uv - 0.5) / (1.0 + amount * beatHit(fade)));
}`),

  effect('fx.beatShake', 'Beat shake', 'Тряска в бит', [
    p('amount', 'Swing', 'Размах', 0, 10, 2.5, 0.1),
    p('fade', 'Fade', 'Затухание', 0.05, 1.5, 0.4, 0.01),
    p('twist', 'Rotation', 'Поворот', 0, 12, 2, 0.1),
  ], `
vec4 effect(vec2 uv) {
  float h = beatHit(fade);
  // Every hit throws the picture another way, then it rings out.
  float a = rand(vec2(u_beat.z, 3.0)) * 2.0 * PI;
  float ring = cos(u_beat.x * 38.0) * h;
  float aspect = u_size.x / u_size.y;
  vec2 off = vec2(cos(a), sin(a) * aspect) * amount * 0.01 * ring;
  float r = radians(twist) * sin(u_beat.x * 31.0 + u_beat.z) * h;
  // A little closer while it shakes, so the edges stay out of the frame.
  float zoom = 1.0 + (amount * 0.02 * aspect + radians(twist) * 0.6) * h;
  vec2 q = (uv - 0.5) * vec2(aspect, 1.0);
  q = vec2(q.x * cos(r) - q.y * sin(r), q.x * sin(r) + q.y * cos(r)) / zoom;
  return src(q / vec2(aspect, 1.0) + 0.5 + off);
}`),

  effect('fx.beatRgb', 'Beat RGB split', 'RGB-сдвиг в бит', [
    p('amount', 'Distance', 'Смещение', 0, 6, 1.5, 0.05),
    p('fade', 'Fade', 'Затухание', 0.05, 1.5, 0.3, 0.01),
    p('angle', 'Angle', 'Угол', 0, 360, 0, 1),
  ], `
vec4 effect(vec2 uv) {
  float a = radians(angle);
  vec2 off = vec2(cos(a), sin(a) * u_size.x / u_size.y) * amount * 0.01 * beatHit(fade);
  vec4 c = src(uv);
  return vec4(src(uv + off).r, c.g, src(uv - off).b, c.a);
}`),

  effect('fx.beatGlitch', 'Beat glitch', 'Глитч в бит', [p('amount', 'Strength', 'Сила', 0, 1, 0.7, 0.01), p('fade', 'Fade', 'Затухание', 0.05, 1.5, 0.25, 0.01)], `
vec4 effect(vec2 uv) {
  float h = beatHit(fade) * amount;
  if (h < 0.004) return src(uv);
  float t = floor(u_beat.x * 24.0) + u_beat.z * 7.0;
  float band = floor(uv.y * 22.0);
  float shift = rand(vec2(band, t)) > 1.0 - h * 0.7 ? (rand(vec2(t, band + 7.0)) - 0.5) * 0.22 * h : 0.0;
  vec2 q = vec2(fract(uv.x + shift), uv.y);
  float split = h * 0.02 * (rand(vec2(t, 3.0)) - 0.5);
  vec4 c = src(q);
  c.r = src(q + vec2(split, 0.0)).r;
  c.b = src(q - vec2(split, 0.0)).b;
  float block = step(1.0 - h * 0.15, rand(floor(uv * vec2(18.0, 10.0)) + t));
  c.rgb = mix(c.rgb, c.gbr, block);
  return c;
}`),

  effect('fx.beatBlur', 'Beat blur', 'Размытие в бит', [p('amount', 'Strength', 'Сила', 0, 1, 0.6, 0.01), p('fade', 'Fade', 'Затухание', 0.05, 1.5, 0.3, 0.01)], `
vec4 effect(vec2 uv) {
  float k = amount * 0.3 * beatHit(fade);
  if (k < 0.001) return src(uv);
  vec4 acc = vec4(0.0);
  for (int i = 0; i < 20; i++) acc += src(0.5 + (uv - 0.5) * (1.0 - k * float(i) / 19.0));
  return acc / 20.0;
}`),

  effect('fx.beatGlow', 'Beat glow', 'Свечение в бит', [
    p('amount', 'Strength', 'Сила', 0, 2, 1, 0.01),
    p('fade', 'Fade', 'Затухание', 0.05, 1.5, 0.35, 0.01),
    p('threshold', 'Threshold', 'Порог', 0, 1, 0.5, 0.01),
  ], `
vec4 effect(vec2 uv) {
  vec4 c = src(uv);
  float h = beatHit(fade) * amount;
  if (h < 0.004) return c;
  vec3 acc = vec3(0.0);
  for (int i = 0; i < 24; i++) {
    float fi = float(i);
    float r = sqrt((fi + 0.5) / 24.0) * 0.03;
    float a = fi * 2.39996;
    vec3 s = src(uv + vec2(cos(a), sin(a) * u_size.x / u_size.y) * r).rgb;
    acc += max(s - threshold, 0.0) / max(0.001, 1.0 - threshold);
  }
  c.rgb += (acc / 24.0 + c.rgb * 0.25) * h;
  return c;
}`),

  effect('fx.beatImpact', 'Impact frame', 'Ударный кадр', [
    p('hold', 'Length', 'Длительность', 0.02, 0.4, 0.08, 0.01),
    p('mode', 'Mode', 'Режим', 0, 2, 0, 1),
    p('amount', 'Strength', 'Сила', 0, 1, 1, 0.01),
  ], `
vec4 effect(vec2 uv) {
  vec4 c = src(uv);
  // Held for a few frames, then gone: an impact frame does not fade.
  if (u_beat.w < 0.5 || u_beat.x >= hold) return c;
  float l = luma(c.rgb);
  int m = int(mode + 0.5);
  vec3 hit = m == 0 ? 1.0 - c.rgb : m == 1 ? vec3(step(0.5, l)) : vec3(1.0 - step(0.42, l));
  return vec4(mix(c.rgb, hit, amount), c.a);
}`),
];

// Effects whose sampling of the picture shifts continuously: with motion blur on
// their clip they are taken across the shutter and blurred (FxDef.moves). Noise,
// stepped jumps, colour and flashes (grain, old film, VHS, glitch, beat glitch,
// flicker, rainbow, beat flash, glow and impact frame) stay at the frame's own moment.
const MOVES = ['fx.wave', 'fx.shake', 'fx.doubleVision', 'fx.prism', 'fx.beatZoom', 'fx.beatShake', 'fx.beatRgb', 'fx.beatBlur'];
// Of those, the ones that stand still while one parameter is 0 (FxDef.movesWhen): a prism
// without pulse, a wave or double vision at speed 0.
const STILL_AT_ZERO: Record<string, string> = { 'fx.wave': 'speed', 'fx.doubleVision': 'speed', 'fx.prism': 'pulse' };
for (const d of BUILTIN_EFFECTS) {
  if (!MOVES.includes(d.id)) continue;
  d.moves = true;
  const at = Object.hasOwn(STILL_AT_ZERO, d.id) ? d.params.findIndex((q) => q.id === STILL_AT_ZERO[d.id]) : -1;
  if (at >= 0) d.movesWhen = (values) => values[at] !== 0;
}

// How far built-in effects draw past the picture, from their parameter values (declaration order).
// fx.outline: width % of the picture's width in every direction (its shader's r).
const REACH: Record<string, (v: number[]) => number> = { 'fx.outline': (v) => v[0] * 0.01 };

/**
 * The distance an effect draws outside the picture, as a fraction of the picture's width in every
 * direction: the compositor gives it (and the effects after it) a transparent margin to draw into.
 * Only built-ins can reach out (mods cannot take over their ids); 0 for every other effect.
 */
export function effectReach(def: FxDef, values: number[]): number {
  if (def.source !== 'builtin' || !Object.hasOwn(REACH, def.id)) return 0;
  const r = REACH[def.id](values);
  return Number.isFinite(r) && r > 0 ? r : 0;
}

export const BUILTIN_TRANSITIONS: FxDef[] = [
  transition('tr.flash', 'Flash', 'Вспышка', [p('intensity', 'Intensity', 'Яркость', 0, 1, 0.9, 0.01)], `
vec4 transition(vec2 uv) {
  float f = 1.0 - abs(progress - 0.5) * 2.0;
  vec4 c = mix(fromColor(uv), toColor(uv), smoothstep(0.4, 0.6, progress));
  return mix(c, vec4(1.0), f * f * intensity);
}`),

  transition('tr.glitch', 'Glitch', 'Глитч', [], `
vec4 transition(vec2 uv) {
  float strength = sin(progress * PI);
  float n = rand(vec2(floor(uv.y * 22.0), floor(progress * 30.0)));
  vec2 shift = vec2((n - 0.5) * 0.22 * strength, 0.0);
  float useTo = step(n, progress);
  vec4 c = mix(fromColor(fract(uv + shift)), toColor(fract(uv - shift)), useTo);
  c.r = mix(fromColor(fract(uv + shift * 1.6)).r, toColor(fract(uv - shift * 1.6)).r, useTo);
  return c;
}`),

  transition('tr.pixelize', 'Pixelize', 'Пиксели', [p('cells', 'Max cell', 'Макс. ячейка', 0.01, 0.2, 0.06, 0.005)], `
vec4 transition(vec2 uv) {
  float d = min(progress, 1.0 - progress);
  float s = ceil(d * 20.0) / 20.0 * cells * 2.0;
  vec2 cell = vec2(s, s * ratio);
  vec2 q = s > 0.0 ? (floor(uv / cell) + 0.5) * cell : uv;
  return mix(fromColor(q), toColor(q), progress);
}`),

  transition('tr.ripple', 'Ripple', 'Рябь', [
    p('amplitude', 'Amplitude', 'Амплитуда', 0, 0.1, 0.03, 0.001),
    p('frequency', 'Frequency', 'Частота', 5, 80, 40, 1),
  ], `
vec4 transition(vec2 uv) {
  vec2 dir = uv - 0.5;
  float dist = length(dir * vec2(ratio, 1.0));
  vec2 off = normalize(dir + 1e-5) * sin(dist * frequency - progress * 20.0) * amplitude * sin(progress * PI);
  return mix(fromColor(uv + off), toColor(uv + off), smoothstep(0.2, 0.8, progress));
}`),

  transition('tr.crossZoom', 'Cross zoom', 'Зум-переход', [p('strength', 'Strength', 'Сила', 0, 1, 0.6, 0.01)], `
vec4 transition(vec2 uv) {
  float s = sin(progress * PI) * strength;
  float m = smoothstep(0.35, 0.65, progress);
  vec4 acc = vec4(0.0);
  for (int i = 0; i < 20; i++) {
    vec2 q = 0.5 + (uv - 0.5) * (1.0 - s * float(i) / 19.0 * 0.3);
    acc += mix(fromColor(q), toColor(q), m);
  }
  return acc / 20.0;
}`),

  transition('tr.burn', 'Burn', 'Выгорание', [], `
vec4 transition(vec2 uv) {
  if (progress >= 1.0) return toColor(uv);
  vec4 a = fromColor(uv);
  vec4 b = toColor(uv);
  float n = rand(floor(uv * vec2(ratio, 1.0) * 60.0)) * 0.25 + luma(a.rgb) * 0.75;
  float edge = progress * 1.2 - 0.1;
  vec4 c = mix(b, a, smoothstep(edge - 0.05, edge + 0.05, n));
  c.rgb += vec3(1.0, 0.45, 0.1) * smoothstep(0.08, 0.0, abs(n - edge)) * 1.5 * c.a;
  return c;
}`),

  transition('tr.blinds', 'Blinds', 'Жалюзи', [p('slats', 'Slats', 'Полосы', 2, 30, 10, 1)], `
vec4 transition(vec2 uv) {
  if (progress <= 0.0) return fromColor(uv);
  if (progress >= 1.0) return toColor(uv);
  float f = fract(uv.x * floor(slats));
  return mix(toColor(uv), fromColor(uv), smoothstep(progress - 0.01, progress + 0.01, f));
}`),

  transition('tr.checker', 'Checkerboard', 'Шахматы', [p('size', 'Squares', 'Клетки', 2, 20, 8, 1)], `
vec4 transition(vec2 uv) {
  vec2 cell = floor(uv * vec2(size * ratio, size));
  float order = mod(cell.x + cell.y, 2.0) * 0.5;
  return mix(fromColor(uv), toColor(uv), clamp((progress - order) * 2.0, 0.0, 1.0));
}`),

  transition('tr.mosaic', 'Mosaic', 'Мозаика', [p('size', 'Tiles', 'Плитки', 2, 40, 12, 1)], `
vec4 transition(vec2 uv) {
  float r = rand(floor(uv * vec2(size * ratio, size)));
  return mix(fromColor(uv), toColor(uv), smoothstep(r - 0.1, r + 0.1, progress * 1.2 - 0.1));
}`),

  transition('tr.heart', 'Heart', 'Сердце', [], `
vec4 transition(vec2 uv) {
  if (progress >= 0.999) return toColor(uv);
  vec2 q = (uv - vec2(0.5, 0.45)) * vec2(ratio, 1.0) / max(1e-4, progress * 1.6);
  float v = pow(q.x * q.x + q.y * q.y - 1.0, 3.0) - q.x * q.x * q.y * q.y * q.y;
  return mix(toColor(uv), fromColor(uv), smoothstep(-0.02, 0.02, v));
}`),

  transition('tr.swirl', 'Swirl', 'Водоворот', [p('turns', 'Turns', 'Обороты', 0, 3, 1, 0.05)], `
vec4 transition(vec2 uv) {
  vec2 q = (uv - 0.5) * vec2(ratio, 1.0);
  float k = sin(progress * PI) * turns * 2.0 * PI * (1.0 - smoothstep(0.0, 0.8, length(q)));
  q = vec2(q.x * cos(k) - q.y * sin(k), q.x * sin(k) + q.y * cos(k));
  vec2 r = q / vec2(ratio, 1.0) + 0.5;
  return mix(fromColor(r), toColor(r), smoothstep(0.3, 0.7, progress));
}`),

  transition('tr.doorway', 'Doorway', 'Двери', [], `
vec4 transition(vec2 uv) {
  float h = progress * 0.5;
  if (uv.x < 0.5 - h) return fromColor(vec2(uv.x + h, uv.y));
  if (uv.x > 0.5 + h) return fromColor(vec2(uv.x - h, uv.y));
  vec4 b = toColor(0.5 + (uv - 0.5) * mix(0.7, 1.0, progress));
  return vec4(b.rgb * mix(0.4, 1.0, progress), b.a);
}`),
  transition('tr.cube', 'Cube', 'Куб', [p('depth', 'Depth', 'Глубина', 0, 0.6, 0.3, 0.01)], `
vec4 transition(vec2 uv) {
  float a = progress * PI * 0.5;
  // The outgoing face turns away to the left while the new one comes round from the right.
  float edge = cos(a) / (cos(a) + sin(a));
  if (uv.x < edge) {
    float x = uv.x / max(edge, 1e-4);
    float s = 1.0 - depth * sin(a) * (1.0 - x);
    float y = (uv.y - 0.5) / s + 0.5;
    if (y < 0.0 || y > 1.0) return vec4(0.0, 0.0, 0.0, 1.0);
    vec4 c = fromColor(vec2(x, y));
    return vec4(c.rgb * (1.0 - 0.45 * sin(a)), c.a);
  }
  float x = (uv.x - edge) / max(1.0 - edge, 1e-4);
  float s = 1.0 - depth * cos(a) * x;
  float y = (uv.y - 0.5) / s + 0.5;
  if (y < 0.0 || y > 1.0) return vec4(0.0, 0.0, 0.0, 1.0);
  vec4 c = toColor(vec2(x, y));
  return vec4(c.rgb * (1.0 - 0.45 * cos(a)), c.a);
}`),

  transition('tr.flip', 'Flip', 'Переворот', [], `
vec4 transition(vec2 uv) {
  // Quick to turn edge-on, slower to land: the card is side-on a little before the middle.
  float a = pow(progress, 0.75) * PI;
  bool front = a < PI * 0.5;
  float w = abs(cos(a));
  float x = (uv.x - 0.5) / max(w, 1e-4) + 0.5;
  // The side turning towards the viewer looks taller.
  float s = 1.0 + 0.25 * sin(a) * (x - 0.5) * (front ? 1.0 : -1.0);
  float y = (uv.y - 0.5) / s + 0.5;
  if (x < 0.0 || x > 1.0 || y < 0.0 || y > 1.0) return vec4(0.0, 0.0, 0.0, 1.0);
  vec4 c = front ? fromColor(vec2(x, y)) : toColor(vec2(x, y));
  return vec4(c.rgb * (0.55 + 0.45 * w), c.a);
}`),

  transition('tr.filmRoll', 'Film roll', 'Плёнка', [p('blur', 'Blur', 'Размытие', 0, 0.3, 0.12, 0.01)], `
vec4 transition(vec2 uv) {
  float e = progress < 0.5 ? 4.0 * progress * progress * progress : 1.0 - pow(-2.0 * progress + 2.0, 3.0) / 2.0;
  float smear = sin(progress * PI) * blur;
  vec4 acc = vec4(0.0);
  for (int i = 0; i < 16; i++) {
    float y = uv.y + e + (float(i) / 15.0 - 0.5) * smear;
    acc += y < 1.0 ? fromColor(vec2(uv.x, y)) : toColor(vec2(uv.x, y - 1.0));
  }
  return acc / 16.0;
}`),

  transition('tr.rgbSlide', 'RGB slide', 'RGB-рывок', [p('split', 'Split', 'Расслоение', 0, 0.12, 0.03, 0.005)], `
vec4 slideAt(vec2 q, float e) {
  q.x += e;
  return q.x < 1.0 ? fromColor(q) : toColor(vec2(q.x - 1.0, q.y));
}
vec4 transition(vec2 uv) {
  float e = progress < 0.5 ? 4.0 * progress * progress * progress : 1.0 - pow(-2.0 * progress + 2.0, 3.0) / 2.0;
  vec2 off = vec2(sin(progress * PI) * split, 0.0);
  return vec4(slideAt(uv + off, e).r, slideAt(uv, e).g, slideAt(uv - off, e).b, 1.0);
}`),

  transition('tr.lightLeak', 'Light leak', 'Засветка', [p('intensity', 'Intensity', 'Яркость', 0, 1, 0.9, 0.01)], `
vec4 transition(vec2 uv) {
  float f = sin(progress * PI);
  vec4 c = mix(fromColor(uv), toColor(uv), smoothstep(0.35, 0.65, progress));
  vec2 q = (uv - vec2(0.15 + progress * 0.7, 0.6)) * vec2(ratio, 1.0);
  float leak = exp(-dot(q, q) * 2.5);
  vec3 warm = mix(vec3(1.0, 0.42, 0.12), vec3(1.0, 0.86, 0.55), uv.y);
  c.rgb = 1.0 - (1.0 - c.rgb) * (1.0 - warm * leak * f * intensity);
  c.rgb += f * f * intensity * 0.2;
  return c;
}`),

  transition('tr.squeeze', 'Squeeze', 'Сжатие', [], `
vec4 transition(vec2 uv) {
  float e = progress < 0.5 ? 4.0 * progress * progress * progress : 1.0 - pow(-2.0 * progress + 2.0, 3.0) / 2.0;
  float cut = 1.0 - e;
  if (uv.x < cut) return fromColor(vec2(uv.x / max(cut, 1e-4), uv.y));
  return toColor(vec2((uv.x - cut) / max(e, 1e-4), uv.y));
}`),

  transition('tr.bounce', 'Bounce', 'Отскок', [], `
float bounceOut(float t) {
  if (t < 1.0 / 2.75) return 7.5625 * t * t;
  if (t < 2.0 / 2.75) { t -= 1.5 / 2.75; return 7.5625 * t * t + 0.75; }
  if (t < 2.5 / 2.75) { t -= 2.25 / 2.75; return 7.5625 * t * t + 0.9375; }
  t -= 2.625 / 2.75;
  return 7.5625 * t * t + 0.984375;
}
vec4 transition(vec2 uv) {
  // The new picture drops in from the top and bounces.
  float y = uv.y - (1.0 - bounceOut(progress));
  if (y < 0.0) {
    vec4 a = fromColor(uv);
    return vec4(a.rgb * (1.0 - 0.5 * progress), a.a);
  }
  return toColor(vec2(uv.x, y));
}`),
];

// Ukrainian names, looked up by the Russian ones.
const UK: Record<string, string> = {
  Пикселизация: 'Пікселізація', 'RGB-сдвиг': 'RGB-зсув', Глитч: 'Гліч', Зерно: 'Зерно', 'Старая плёнка': 'Стара плівка',
  'VHS-кассета': 'VHS-касета', Свечение: 'Світіння', Зеркало: 'Дзеркало', Калейдоскоп: 'Калейдоскоп', 'Рыбий глаз': 'Риб’яче око',
  Водоворот: 'Вир', Волна: 'Хвиля', 'Тряска камеры': 'Трясіння камери', 'Радиальное размытие': 'Радіальне розмиття',
  Постеризация: 'Постеризація', Набросок: 'Ескіз', Полутон: 'Півтон', Негатив: 'Негатив', 'Порог (Ч/Б)': 'Поріг (Ч/Б)',
  Тиснение: 'Тиснення', Вспышка: 'Спалах', Пиксели: 'Пікселі', Рябь: 'Брижі', 'Зум-переход': 'Зум-перехід',
  Выгорание: 'Вигоряння', Жалюзи: 'Жалюзі', Шахматы: 'Шахи', Мозаика: 'Мозаїка', Сердце: 'Серце', Двери: 'Двері',
  Сила: 'Сила', Смещение: 'Зміщення', Амплитуда: 'Амплітуда', Угол: 'Кут', 'Макс. ячейка': 'Макс. комірка', Цвет: 'Колір',
  'Центр X': 'Центр X', 'Центр Y': 'Центр Y', Частота: 'Частота', Яркость: 'Яскравість', Уровень: 'Рівень', Уровни: 'Рівні',
  Режим: 'Режим', Радиус: 'Радіус', Поворот: 'Поворот', Сегменты: 'Сегменти', 'Размер ячейки': 'Розмір комірки',
  'Размер точек': 'Розмір точок', Размер: 'Розмір', Клетки: 'Клітинки', Плитки: 'Плитки', Полосы: 'Смуги', Мягкость: 'М’якість',
  Скорость: 'Швидкість', 'Толщина линий': 'Товщина ліній', Порог: 'Поріг', Обороты: 'Оберти',
  'Размытие движения': 'Розмиття руху', 'Тилт-шифт': 'Тілт-шифт', Призма: 'Призма', Мерцание: 'Мерехтіння', Радуга: 'Веселка',
  Двоение: 'Двоїння', Куб: 'Куб', Переворот: 'Переворот', Плёнка: 'Плівка', 'RGB-рывок': 'RGB-ривок', Засветка: 'Засвітка',
  Сжатие: 'Стиснення', Отскок: 'Відскок', Длина: 'Довжина', Положение: 'Положення', 'Ширина фокуса': 'Ширина фокуса',
  Размытие: 'Розмиття', Пульсация: 'Пульсація', Глубина: 'Глибина', Расслоение: 'Розшарування',
  'Вспышка в бит': 'Спалах у біт', 'Удар зумом в бит': 'Удар зумом у біт', 'Тряска в бит': 'Трясіння в біт',
  'RGB-сдвиг в бит': 'RGB-зсув у біт', 'Глитч в бит': 'Гліч у біт', 'Размытие в бит': 'Розмиття в біт',
  'Свечение в бит': 'Світіння в біт', 'Ударный кадр': 'Ударний кадр', Затухание: 'Згасання', Размах: 'Розмах',
  'Тон: тёмный — светлый': 'Тон: темний — світлий', Длительность: 'Тривалість',
  Обводка: 'Обведення', Толщина: 'Товщина', Белизна: 'Білизна',
};
for (const def of [...BUILTIN_EFFECTS, ...BUILTIN_TRANSITIONS]) {
  if (def.nameRu) def.nameUk = UK[def.nameRu];
  for (const p of def.params) if (p.nameRu) p.nameUk = UK[p.nameRu];
}
