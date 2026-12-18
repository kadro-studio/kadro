// Beat tracking on mono PCM: spectral-flux onsets, a tempo estimate from the
// onset envelope's autocorrelation, then beats chosen by dynamic programming
// (Ellis, "Beat Tracking by Dynamic Programming", 2007): each beat sits on a
// strong onset while consecutive beats stay about one tempo period apart. The
// beats follow the music itself, so they do not drift away over a long song.

const FFT = 1024;
const HOP = 256;
/**
 * Seconds from the start of an analysis frame to the sound that makes its flux
 * peak. With a Hann window and log magnitudes an attack shows as soon as it
 * enters the window's tail, well before the window's middle (measured on click
 * tracks, see the beat tests).
 */
const LEAD = 0.041;

function fftMagnitudes(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k;
        const b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nr;
      }
    }
  }
}

/**
 * Analysis bands, as FFT bin edges at 16 kHz: about a third of an octave each.
 * Summing the spectrum into bands before comparing frames keeps a hi-hat, which
 * fills hundreds of bins, from outweighing a kick drum, which fills a dozen.
 */
const BAND_EDGES = [2, 4, 6, 8, 10, 13, 17, 21, 27, 34, 43, 54, 69, 88, 111, 141, 179, 227, 288, 365, 464, 512];
/** Bands below ~200 Hz (kick, bass) count double: that is where the beat is felt. */
const LOW_BANDS = 5;

/** Onset strength per hop: the rise of each band's (compressed) level, summed over the bands. */
export function onsetEnvelope(pcm: Float32Array): Float32Array {
  return envelopes(pcm, 0).env;
}

/**
 * The onset envelope (onsetEnvelope) and, for onsetShape, each band's amplitude
 * before the log over the first `keep` hops (one row of `bands` values per hop).
 */
function envelopes(pcm: Float32Array, keep: number): { env: Float32Array; amps: Float32Array; bands: number } {
  const frames = Math.max(0, Math.floor((pcm.length - FFT) / HOP) + 1);
  const env = new Float32Array(frames);
  const win = new Float64Array(FFT).map((_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FFT - 1)));
  const re = new Float64Array(FFT);
  const im = new Float64Array(FFT);
  const bands = BAND_EDGES.length - 1;
  const kept = Math.max(0, Math.min(frames, keep));
  const amps = new Float32Array(kept * bands);
  let prev = new Float64Array(bands);
  let cur = new Float64Array(bands);
  for (let f = 0; f < frames; f++) {
    const off = f * HOP;
    for (let i = 0; i < FFT; i++) {
      re[i] = pcm[off + i] * win[i];
      im[i] = 0;
    }
    fftMagnitudes(re, im);
    let flux = 0;
    for (let b = 0; b < bands; b++) {
      let power = 0;
      for (let k = BAND_EDGES[b]; k < BAND_EDGES[b + 1]; k++) power += re[k] * re[k] + im[k] * im[k];
      // 1 is a full-scale tone; the log keeps quiet passages from vanishing next to loud ones.
      const amp = (50 * Math.sqrt(power)) / (FFT / 4);
      if (f < kept) amps[f * bands + b] = amp;
      cur[b] = Math.log1p(amp);
      const d = cur[b] - prev[b];
      if (d > 0) flux += b < LOW_BANDS ? 2 * d : d;
    }
    env[f] = f === 0 ? 0 : flux;
    [prev, cur] = [cur, prev];
  }
  return { env, amps, bands };
}

/** Hops a lasting rise or fall compares on each side (see lastingStep). */
const RISE_HOPS = 3;

/**
 * How far each band's level at hops h to h + RISE_HOPS - 1 stays above (sign 1:
 * the lasting rise) or below (sign -1: the lasting fall) all of its level over
 * the RISE_HOPS hops before, summed over the bands like the flux. `levels` has one
 * row of `bands` values per hop. A hit or a note lifts its bands for longer than
 * three hops; the ripple of a steady tone, a hum or a drone (partials beating
 * inside a band, the frames of an mp3 or AAC file) goes up and down from hop to
 * hop and leaves next to nothing, though the flux of it can look like a beat.
 */
function lastingStep(levels: Float32Array, h: number, bands: number, sign: number): number {
  let sum = 0;
  for (let b = 0; b < bands; b++) {
    let after = Infinity;
    for (let k = h; k < h + RISE_HOPS; k++) after = Math.min(after, sign * levels[k * bands + b]);
    let before = -Infinity;
    for (let k = h - RISE_HOPS; k < h; k++) before = Math.max(before, sign * levels[k * bands + b]);
    if (after > before) sum += b < LOW_BANDS ? 2 * (after - before) : after - before;
  }
  return sum;
}

/** The amplitude a full-scale sine gives its band (the value envelopes() takes the log of). */
const FULL_BAND = 61;

/**
 * The 99th percentiles of the lasting rise and of the lasting fall (lastingStep)
 * over the hops of `amps` (envelopes), on band levels that do not depend on how
 * loud the file is: it is first turned up or down until its loudest band (the
 * 95th percentile over the hops) is as loud as a full-scale sine's (FULL_BAND),
 * so a quiet song is judged like the same song played loud.
 */
function onsetShape(amps: Float32Array, bands: number): { rise: number; fall: number } {
  const frames = Math.floor(amps.length / bands);
  const loudest = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let m = 0;
    for (let b = 0; b < bands; b++) m = Math.max(m, amps[f * bands + b]);
    loudest[f] = m;
  }
  const ref = quantile(loudest, 0.95);
  const gain = ref > 0 ? FULL_BAND / ref : 1;
  const levels = new Float32Array(amps.length);
  for (let i = 0; i < amps.length; i++) levels[i] = Math.log1p(gain * amps[i]);
  const rise = new Float32Array(frames);
  const fall = new Float32Array(frames);
  for (let h = RISE_HOPS; h + RISE_HOPS <= frames; h++) {
    rise[h] = lastingStep(levels, h, bands, 1);
    fall[h] = lastingStep(levels, h, bands, -1);
  }
  return { rise: quantile(rise, 0.99), fall: quantile(fall, 0.99) };
}

export interface BeatAnalysis {
  bpm: number;
  /** Beat times in seconds. */
  beats: number[];
  /** Individual accents in seconds. */
  onsets: number[];
  /**
   * The tempo stands out clearly (or holds throughout a long file) and is made of
   * real onsets: music with a beat, not speech, noise, ambience or a steady tone.
   */
  steady: boolean;
  /**
   * No real onsets (RISE_FLOOR) where the tempo is measured (the first 4
   * minutes): a steady tone, a hum, a drone or a held chord, whose beats and
   * onsets are only the ripple of the held sound; never steady. Hits too far
   * apart to fill 1 % of the hops do not count either (a lone click, a click
   * every 2 s, a kick every 8 s). False when the sound is too short to tell
   * (fewer than 8 hops).
   */
  held: boolean;
}

/** Sub-frame position of a peak at frame i (-0.5..0.5), from its two neighbours. */
function peakOffset(env: Float32Array, i: number): number {
  if (i <= 0 || i >= env.length - 1) return 0;
  const a = env[i - 1];
  const b = env[i];
  const c = env[i + 1];
  if (b < a || b < c) return 0;
  const curve = a - 2 * b + c;
  return curve < -1e-9 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / curve)) : 0;
}

/**
 * When a tempo stands out (standsOut): how far the autocorrelation at the beat
 * period rises above its level over all the tempos looked at (60 to 200 BPM).
 * Measured in round 1 on about 330 sounds (the beat-01 checks of the dynamics
 * tests: game soundtracks and voice lines, Windows sounds, synthetic music and
 * speech):
 * - CONTRAST, the peak over the median: music with a clear beat reaches 2 and
 *   more (synthetic songs 40 to 50); recorded speech of 20 s to 3 min stays at
 *   1.3 or less, synthesised speech at 1.4 or less, noise near 1, and a voice-over
 *   with the song leaking into the microphone at −20 dB at 1.42 or less.
 * - Z, the peak's distance from the median in median absolute deviations, decides
 *   from 30 s on: beat tracks whose contrast stays under 2 still reach 4.5 and
 *   more, while speech reaches 3.21 at most (10 to 20 minutes of it 2.3 at most).
 * Short files need more (STEADY_SHORT) and every file needs real onsets
 * (RISE_FLOOR); songs whose beat stands out less have a second way
 * (REGULAR_SECONDS). What the whole test lets through: see `steady` in
 * analyzeBeats. The small floors keep a near-silent level from dividing by
 * almost nothing.
 */
const STEADY_CONTRAST = 2;
const STEADY_CONTRAST_FLOOR = 0.02;
const STEADY_Z = 4.5;
const STEADY_Z_FLOOR = 0.005;
const STEADY_Z_SECONDS = 30;

/**
 * The contrast a short file needs instead of STEADY_CONTRAST, as [shorter than
 * (seconds), contrast]: the first row that applies counts. The fewer the frames,
 * the more a chance peak stands out. Measured in fix round 2: speech that passed
 * the plain test (cuts of synthesised speech at random places, recorded voice
 * lines) reaches a contrast of 2.4 at 7 to 10 s, 4.6 at 4 to 7 s and 9 under
 * 4 s, while short music files (Windows rings and alarms, game club loops)
 * reach 4.3 to 29 under 8 s and 6.5 to 29 under 4 s. Under 2 s there are too
 * few beats to tell a tempo from chance. The length is the sound's own, less
 * SHORT_SLACK: a loop of exactly 2, 4 or 8 s counts as that long, also when its
 * codec (Opus) gives a few milliseconds less. Of 79 voice lines that passed, 2
 * still do, of 49 short sound effects 7 (loops, jingles, a charging whine);
 * every short music file but a 2 s scratch still passes, and of 4 and 6 s cuts
 * of songs that passed about four in five (from 8 s on all of them).
 */
const STEADY_SHORT: readonly (readonly [number, number])[] = [
  [2, Infinity],
  [4, 5],
  [8, 3],
];
const SHORT_SLACK = 0.05;

/**
 * Real onsets: the 99th percentile of the lasting rise (onsetShape) over the
 * hops the tempo is measured on must reach this, or the sound is `held` and
 * never steady. The levels are taken as if the file were played at full level,
 * so the test says the same for a quiet file as for a loud one. Measured in fix
 * round 2: steady tones, hums and drones (sines, chords, mains hum, sub-bass
 * drones; wav, mp3, AAC and Opus; loud or 40 dB down) reach 0.81 at most and
 * mostly stay under 0.3, while every song and game track that passes the tempo
 * tests reaches 1.55 or more (most of them 3 and more). Not told apart: in a pad
 * of detuned voices the beating partials lift whole bands for longer than three
 * hops (0.6 to 2.8), and a tremolo or a vibrato reaches 1.6 to 5.7: those still
 * pass when their tempo stands out. The plain onset envelope cannot even tell
 * a tone from music: the ripple of a sub-bass drone reaches 1.85 there, more
 * than quiet music.
 */
const RISE_FLOOR = 1.2;

/** Seconds from the start the tempo is measured on (and the onsets checked on). */
const TEMPO_SECONDS = 240;

/**
 * Tempo period in frames (fractional): the autocorrelation lag between 60 and
 * 200 BPM whose multiples agree, gently weighted towards 120 BPM to avoid
 * picking half or double the tempo. `contrast` (the peak over the median) and
 * `z` (its distance from the median in median absolute deviations) tell how
 * clearly that lag stands out (standsOut): speech, noise and ambience have no
 * lag that does.
 */
function tempoPeriod(score: Float32Array, dt: number): { period: number; contrast: number; z: number } {
  const n = score.length;
  const minLag = Math.max(2, Math.floor(60 / 200 / dt));
  const maxLag = Math.min(Math.ceil(60 / 60 / dt), Math.floor((n - 2) / 2));
  if (maxLag <= minLag) return { period: 0, contrast: 0, z: 0 };
  const top = 2 * maxLag + 2;
  const acf = new Float64Array(top + 1);
  // A long song says the same as its first minutes, at a fraction of the cost.
  const span = Math.min(n, Math.round(TEMPO_SECONDS / dt));
  for (let lag = minLag - 1; lag <= top; lag++) {
    let s = 0;
    const m = span - lag;
    for (let i = 0; i < m; i++) s += score[i] * score[i + lag];
    acf[lag] = m > 0 ? s / m : 0;
  }
  const strength = (lag: number): number => {
    const bpm = 60 / (lag * dt);
    const prior = Math.exp((-0.5 * Math.log2(bpm / 120) ** 2) / 0.5);
    return (acf[lag] + 0.5 * acf[2 * lag] + 0.25 * acf[2 * lag - 1] + 0.25 * acf[2 * lag + 1]) * prior;
  };
  let best = 0;
  let bestScore = 0;
  for (let lag = minLag; lag <= maxLag; lag++) {
    const s = strength(lag);
    if (s > bestScore) {
      bestScore = s;
      best = lag;
    }
  }
  if (!best) return { period: 0, contrast: 0, z: 0 };
  // How clearly the lag found stands out of all the others.
  const level: number[] = [];
  for (let lag = minLag; lag <= maxLag; lag++) level.push(acf[lag]);
  level.sort((x, y) => x - y);
  const median = level[level.length >> 1];
  const spread = level.map((v) => Math.abs(v - median)).sort((x, y) => x - y)[level.length >> 1];
  const peak = Math.max(acf[best - 1], acf[best], acf[best + 1]);
  const contrast = peak / (median + STEADY_CONTRAST_FLOOR);
  const z = (peak - median) / (spread + STEADY_Z_FLOOR);
  // Refine between frames with a parabola through the neighbours.
  if (best > minLag && best < maxLag) {
    const a = strength(best - 1);
    const b = bestScore;
    const c = strength(best + 1);
    const curve = a - 2 * b + c;
    if (curve < -1e-12) return { period: best + Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / curve)), contrast, z };
  }
  return { period: best, contrast, z };
}

/**
 * Whether the tempo found stands out clearly (STEADY_CONTRAST, STEADY_SHORT,
 * STEADY_Z): `seconds` is the sound's length, `span` the seconds its frames cover.
 */
function standsOut(tempo: { contrast: number; z: number }, seconds: number, span: number): boolean {
  const short = STEADY_SHORT.find(([under]) => seconds < under - SHORT_SLACK);
  return tempo.contrast >= (short ? short[1] : STEADY_CONTRAST) || (span >= STEADY_Z_SECONDS && tempo.z >= STEADY_Z);
}

/** The q-quantile (0..1) of xs, by sorting a copy. */
function quantile(xs: Float32Array, q: number): number {
  if (!xs.length) return 0;
  const sorted = Float32Array.from(xs).sort();
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
}

/**
 * A second way to a steady beat, for songs whose beat stands out less than the
 * contrast and z tests ask (a dense mix, a march, muzak): at least
 * REGULAR_SECONDS long, a contrast of REGULAR_CONTRAST or more, the tempo of
 * the whole found again (within REGULAR_TEMPO) in three separate stretches (the
 * middle REGULAR_STRETCH seconds of each third), beats evenly spaced
 * (REGULAR_EVEN of the gaps within REGULAR_GAP of the median gap), and struck
 * notes: lasting rises (onsetShape) of REGULAR_STRUCK times the lasting falls or
 * more. Each test alone lets speech or sound through: the pull of the tempo
 * search towards 120 BPM gives the stretches of running water one tempo too, and
 * the partials of a pad or drone of detuned voices beat at one rate throughout,
 * with even gaps. But such a pad swells and fades alike, as much fall as rise
 * (rises 1.15 times the falls at most), while a struck or plucked note jumps up
 * and dies away slowly (1.55 to 2.15 in the songs this way lets through).
 * Together, in fix round 2, the tests let through 3 of 195 songs and game tracks
 * the other tests reject, but no speech, sound effect, noise, tone or pad
 * (detuned saw pads and drones of 5 to 30 cents, 30 to 90 s, with and without a
 * swell). Music whose notes stop as abruptly as they start (an organ, gated
 * synths, notes cut off while still sounding) does not pass this way. Of speech
 * from 40 s on, only counting aloud at an even pace reaches a contrast of 1.5
 * (and passes the contrast test anyway).
 */
const REGULAR_SECONDS = 40;
const REGULAR_CONTRAST = 1.5;
const REGULAR_TEMPO = 0.03;
const REGULAR_STRETCH = 20;
const REGULAR_EVEN = 0.85;
const REGULAR_GAP = 0.08;
const REGULAR_STRUCK = 1.3;

/**
 * The second way to a steady beat (see REGULAR_SECONDS), but for the struck notes
 * (REGULAR_STRUCK), which analyzeBeats checks; `period` is the tempo of the whole.
 */
function regularThroughout(score: Float32Array, dt: number, period: number, contrast: number, beats: number[]): boolean {
  const n = score.length;
  if (n * dt < REGULAR_SECONDS || contrast < REGULAR_CONTRAST || beats.length < 3) return false;
  const gaps: number[] = [];
  for (let k = 1; k < beats.length; k++) gaps.push(beats[k] - beats[k - 1]);
  const median = [...gaps].sort((a, b) => a - b)[gaps.length >> 1];
  if (gaps.filter((g) => Math.abs(g - median) <= REGULAR_GAP * median).length < REGULAR_EVEN * gaps.length) return false;
  const third = Math.floor(n / 3);
  const len = Math.min(third, Math.round(REGULAR_STRETCH / dt));
  for (let k = 0; k < 3; k++) {
    const from = k * third + ((third - len) >> 1);
    const part = tempoPeriod(score.subarray(from, from + len), dt).period;
    if (!(part > 0) || Math.abs(period / part - 1) > REGULAR_TEMPO) return false;
  }
  return true;
}

export function analyzeBeats(pcm: Float32Array, rate: number): BeatAnalysis {
  const dt = HOP / rate;
  const { env, amps, bands } = envelopes(pcm, Math.round(TEMPO_SECONDS / dt));
  const lead = LEAD * (16000 / rate);
  const n = env.length;
  if (n < 8) return { bpm: 0, beats: [], onsets: [], steady: false, held: false };
  const shape = onsetShape(amps, bands);
  const held = shape.rise < RISE_FLOOR;

  let mean = 0;
  for (const v of env) mean += v;
  mean /= n;
  let sd = 0;
  for (const v of env) sd += (v - mean) ** 2;
  sd = Math.sqrt(sd / n);

  // Onsets: local maxima above a moving average plus a fraction of the spread.
  const w = Math.round(0.4 / dt);
  const prefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i] + env[i];
  const localMean = (i: number, half: number): number => {
    const a = Math.max(0, i - half);
    const b = Math.min(n - 1, i + half);
    return (prefix[b + 1] - prefix[a]) / (b - a + 1);
  };
  const onsets: number[] = [];
  let lastOnset = -1e9;
  for (let i = 1; i < n - 1; i++) {
    const isPeak = env[i] >= env[i - 1] && env[i] >= env[i + 1];
    if (isPeak && env[i] > localMean(i, w) + 0.5 * sd && env[i] > mean && i * dt - lastOnset > 0.12) {
      onsets.push(Math.max(0, (i + peakOffset(env, i)) * dt + lead));
      lastOnset = i * dt;
    }
  }
  if (sd < 1e-6) return { bpm: 0, beats: onsets, onsets, steady: false, held };

  // What the tracker listens to: onsets standing out of their surroundings, in units of the spread.
  const score = new Float32Array(n);
  const half = Math.round(0.75 / dt);
  let power = 0;
  for (let i = 0; i < n; i++) {
    const v = Math.max(0, env[i] - localMean(i, half));
    score[i] = v;
    power += v * v;
  }
  const norm = Math.sqrt(power / n);
  if (norm < 1e-9) return { bpm: 0, beats: onsets, onsets, steady: false, held };
  for (let i = 0; i < n; i++) score[i] /= norm;

  const tempo = tempoPeriod(score, dt);
  const { period } = tempo;
  if (!(period > 0)) return { bpm: 0, beats: onsets, onsets, steady: false, held };

  // Best chain of beats ending at each frame: the onset there, plus the best
  // earlier beat about one period back (the further from one period, the dearer).
  const TIGHT = 100;
  const lo = Math.max(1, Math.round(period / 2));
  const hi = Math.max(lo + 1, Math.round(period * 2));
  const cost = new Float64Array(hi + 1);
  for (let gap = lo; gap <= hi; gap++) cost[gap] = -TIGHT * Math.log(gap / period) ** 2;
  const total = new Float64Array(n);
  const back = new Int32Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    let best = 0;
    let from = -1;
    for (let gap = lo; gap <= hi && gap <= i; gap++) {
      const v = total[i - gap] + cost[gap];
      if (v > best) {
        best = v;
        from = i - gap;
      }
    }
    total[i] = score[i] + best;
    back[i] = from;
  }
  // The chain ends at the strongest frame of the last period.
  let end = n - 1;
  for (let i = Math.max(0, n - 1 - Math.round(period)); i < n; i++) if (total[i] > total[end]) end = i;
  const frames: number[] = [];
  for (let i = end; i >= 0; i = back[i]) frames.push(i);
  frames.reverse();

  // Beats in the silence before the music starts or after it ends are dropped.
  const loud = new Float64Array(frames.length);
  let level = 0;
  for (let k = 0; k < frames.length; k++) {
    loud[k] = localMean(frames[k], Math.max(1, Math.round(period / 2)));
    level += loud[k];
  }
  level /= Math.max(1, frames.length);
  let first = 0;
  let last = frames.length - 1;
  while (first < last && loud[first] < 0.1 * level) first++;
  while (last > first && loud[last] < 0.1 * level) last--;

  const beats: number[] = [];
  for (let k = first; k <= last; k++) {
    const i = frames[k];
    beats.push(Math.max(0, (i + peakOffset(env, i)) * dt + lead));
  }
  if (beats.length < 2) return { bpm: Math.round(60 / (period * dt)), beats: beats.length ? beats : onsets, onsets, steady: false, held };
  // The tempo as played: the typical distance between the beats found.
  const gaps: number[] = [];
  for (let k = 1; k < beats.length; k++) gaps.push(beats[k] - beats[k - 1]);
  gaps.sort((a, b) => a - b);
  // Frames are 16 ms apart, so single gaps are coarse: average them, leaving out the odd ones.
  const cut = Math.floor(gaps.length * 0.1);
  const kept = gaps.slice(cut, gaps.length - cut);
  const typical = kept.reduce((a, b) => a + b, 0) / kept.length;
  // Steady: real onsets, and a tempo that stands out or holds throughout with
  // struck notes. Measured in fix round 2 on files with 4 beats or more: 132 of
  // 195 songs and game tracks pass (130 before the round), and 15 of 40 mixes of
  // them with speech, but no tone, hum or drone (54 of 86 before), no noise, 2
  // of 302 voice lines (79 before), 3 of 67 voice-overs (counting aloud, two
  // 10 s strings of shouted lines) and 8 of 265 sound effects (51 before).
  const steady =
    !held &&
    (standsOut(tempo, pcm.length / rate, n * dt) ||
      (shape.rise >= REGULAR_STRUCK * shape.fall && regularThroughout(score, dt, period, tempo.contrast, beats)));
  return { bpm: Math.round((60 / typical) * 10) / 10, beats, onsets, steady, held };
}
