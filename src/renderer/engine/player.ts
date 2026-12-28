// Live preview: keeps a pool of <video>/<audio> elements in sync with the
// timeline clock, routes their sound through Web Audio (per-clip gain) and
// draws each frame with the WebGL compositor.
import { AUDIO_FX, mediaUrl } from '../../shared/api';
import { api } from '../api';
import { clipEnd, mediaMap, projectDuration } from '../core/project';
import { clipGain, clipHasAudio, resolveScene, soloActive, type LayerPlan } from '../core/scene';
import { hasCurve, sourceTimeAt, speedAt } from '../core/speed';
import { snapToFrame } from '../core/time';
import { previewPath, type Clip, type MediaAsset, type MediaRuntime, type Project } from '../core/types';
import { setPlayhead, useEditor } from '../store/editor';
import { usePrefs } from '../store/prefs';
import { Compositor, type TexSource } from './gl';
import { buildItems, type SourceProvider } from './items';
import { onLutLoaded } from './lut';
import { feedScopes } from './scopes';
import { onFontsLoaded } from './fonts';
import { hasMotionBlur, motionSamples } from './motion';

/**
 * Where an element or a picture stands with its file. 'look': the file is being looked for, nothing is
 * requested yet; 'hold': kept from the project before (loaded), its file being looked for again; 'ok':
 * found, loading or playing; 'gone': not there, nothing requested; 'failed': it reported an error and was
 * stopped. Only 'ok' plays; 'look' shows what the compositor keeps of the clip's same file, if anything.
 */
type FileState = 'look' | 'hold' | 'ok' | 'gone' | 'failed';

interface Tracked {
  mediaId: string;
  state: FileState;
  /** The media's runtime status when its file was found not there or it failed: a change looks again. */
  status: MediaRuntime['status'] | undefined;
  /** Look-ups so far: the answer to an older one is dropped. */
  looks: number;
}

/** What a frame wants of a clip's element. */
interface Want {
  clip: Clip;
  m: MediaAsset;
  sourceTime: number;
  active: boolean;
  gain: number;
  /** Clip-local time, for the speed at this moment. */
  local: number;
}

interface MediaEl extends Tracked {
  el: HTMLMediaElement;
  /** The URL it plays (set on the element once the file is found). */
  src: string;
  /** What the last frame wanted of it while its file was being looked for. */
  wanted: { w: Want; playing: boolean; fps: number } | null;
  gain: GainNode | null;
  /** low shelf, peaking, high shelf (same settings as the export filters). */
  eq: BiquadFilterNode[];
  comp: DynamicsCompressorNode | null;
  /** Last applied audio settings, to avoid touching nodes every frame. */
  fxKey: string;
  lastUsed: number;
  clipId: string;
}

interface Picture extends Tracked {
  img: HTMLImageElement;
  src: string;
}

/** A media's file as store/media.ts tells files apart: path, duration and size. */
type FileId = Pick<MediaAsset, 'path' | 'duration' | 'size'>;
const fileOf = (m: MediaAsset): FileId => ({ path: m.path, duration: m.duration, size: m.size });

/** The same file, or the same bytes found at another path (moved, renamed, copied), as store/media.ts sameSource. */
function sameFile(a: FileId, b: FileId): boolean {
  if (a.path === b.path && a.duration === b.duration && a.size === b.size) return true;
  return a.size > 0 && b.size === a.size && Math.abs(a.duration - b.duration) < 0.05;
}

/**
 * True when a media has a file to play: not an empty template slot or a media whose address was taken
 * out on open (path ''), and not a file found missing. Only these get an element or a picture, so
 * nothing asks the protocol for a file that is not there.
 */
function playable(m: MediaAsset, rt: MediaRuntime | undefined): boolean {
  return !!m.path && rt?.status !== 'missing';
}

/** Whether a file is there (one IPC call, no media request). A question that fails counts as there, as before. */
async function fileThere(path: string): Promise<boolean> {
  try {
    return (await api.exists(path)) !== false;
  } catch {
    return true;
  }
}

/** Stops an element's loading: nothing more is requested or retried. */
function stopLoading(el: HTMLMediaElement): void {
  el.removeAttribute('src');
  el.load();
}

const PRELOAD_AHEAD = 2;

/**
 * Where playback stops: the end of the project, or with looping on the in/out
 * range (whole project when no marks are set) that it repeats.
 */
function playRange(p: Project): { start: number; end: number; looping: boolean } {
  const dur = projectDuration(p);
  if (!usePrefs.getState().loopPlayback) return { start: 0, end: dur, looping: false };
  const start = Math.max(0, p.markIn ?? 0);
  const end = Math.min(dur, p.markOut ?? dur);
  return end > start ? { start, end, looping: true } : { start: 0, end: dur, looping: true };
}
const MAX_IDLE_ELEMENTS = 8;

class Player implements SourceProvider {
  private comp: Compositor | null = null;
  private host: HTMLDivElement | null = null;
  private elements = new Map<string, MediaEl>();
  private images = new Map<string, Picture>();
  /** The file of the frame the compositor keeps for each clip (v:<clipId>), so another file never shows it. */
  private framesOf = new Map<string, FileId>();
  private audioCtx: AudioContext | null = null;
  private master: GainNode | null = null;
  private raf = 0;
  private renderQueued = false;
  private startWall = 0;
  private startTime = 0;
  private unsub: (() => void) | null = null;

  attach(canvas: HTMLCanvasElement): void {
    this.detach();
    this.comp = new Compositor(canvas);
    if (!this.host) {
      this.host = document.createElement('div');
      this.host.style.cssText = 'position:fixed;left:-10px;top:-10px;width:1px;height:1px;overflow:hidden;opacity:0;pointer-events:none';
      document.body.appendChild(this.host);
    }
    let prev = useEditor.getState();
    this.unsub = useEditor.subscribe((s) => {
      if (
        s.project !== prev.project ||
        s.playhead !== prev.playhead ||
        s.previewScale !== prev.previewScale ||
        s.runtime !== prev.runtime
      ) {
        if (s.runtime !== prev.runtime) {
          // Only loadProject starts the runtime afresh (setRuntime always adds a media's entry): another project.
          if (Object.keys(s.runtime).length === 0) this.projectLoaded(s.project);
          else this.refreshSources(s.project);
        }
        this.requestRender();
      }
      prev = s;
    });
    const unsubPrefs = usePrefs.subscribe((p, old) => {
      if (p.useProxies === old.useProxies) return;
      this.refreshSources(useEditor.getState().project);
      this.requestRender();
    });
    const unsubLut = onLutLoaded(() => this.requestRender());
    const unsubFonts = onFontsLoaded(() => this.requestRender());
    const unsubEditor = this.unsub;
    this.unsub = () => {
      unsubEditor();
      unsubPrefs();
      unsubLut();
      unsubFonts();
    };
    this.requestRender();
  }

  detach(): void {
    this.unsub?.();
    this.unsub = null;
    this.comp?.dispose(false);
    this.comp = null;
  }

  // -------------------------------------------------------------------------
  // Transport

  get playing(): boolean {
    return useEditor.getState().playing;
  }

  private ensureAudio(): AudioContext {
    if (!this.audioCtx) {
      this.audioCtx = new AudioContext({ latencyHint: 'interactive' });
      this.master = this.audioCtx.createGain();
      this.master.connect(this.audioCtx.destination);
    }
    return this.audioCtx;
  }

  play(): void {
    const s = useEditor.getState();
    if (s.playing) return;
    const ctx = this.ensureAudio();
    void ctx.resume();
    const range = playRange(s.project);
    let t = s.playhead;
    if (range.end > 0 && t >= range.end - 1e-3) t = range.start;
    else if (range.looping && t < range.start) t = range.start;
    this.startTime = t;
    this.startWall = performance.now();
    useEditor.setState({ playing: true, playhead: t });
    cancelAnimationFrame(this.raf);
    this.raf = requestAnimationFrame(this.tick);
  }

  /** Overall preview volume (0 silences the project, e.g. while recording a voice-over). */
  setMasterVolume(v: number): void {
    this.ensureAudio();
    this.master!.gain.value = v;
  }

  pause(): void {
    if (!this.playing) return;
    cancelAnimationFrame(this.raf);
    useEditor.setState({ playing: false });
    for (const m of this.elements.values()) {
      m.el.pause();
      this.setGain(m, 0);
    }
    const s = useEditor.getState();
    setPlayhead(snapToFrame(s.playhead, s.project.settings.fps));
    this.requestRender();
  }

  toggle(): void {
    if (this.playing) this.pause();
    else this.play();
  }

  seek(t: number): void {
    const s = useEditor.getState();
    const tt = Math.max(0, t);
    if (s.playing) {
      this.startTime = tt;
      this.startWall = performance.now();
      setPlayhead(tt);
    } else {
      setPlayhead(snapToFrame(tt, s.project.settings.fps));
    }
  }

  stepFrames(n: number): void {
    const s = useEditor.getState();
    this.pause();
    const fps = s.project.settings.fps;
    this.seek(snapToFrame(s.playhead, fps) + n / fps);
  }

  private tick = (): void => {
    const s = useEditor.getState();
    if (!s.playing) return;
    const range = playRange(s.project);
    let t = this.startTime + (performance.now() - this.startWall) / 1000;
    if (t >= range.end) {
      if (range.looping && range.end - range.start > 0.05) {
        // Start over: the media elements re-sync to the new time on the next frame.
        this.startTime = t = range.start;
        this.startWall = performance.now();
      } else {
        setPlayhead(range.end);
        this.pause();
        return;
      }
    }
    setPlayhead(t);
    this.renderFrame(t, true);
    this.raf = requestAnimationFrame(this.tick);
  };

  requestRender(): void {
    if (this.renderQueued) return;
    this.renderQueued = true;
    requestAnimationFrame(() => {
      this.renderQueued = false;
      if (!this.playing) this.renderFrame(useEditor.getState().playhead, false);
    });
  }

  // -------------------------------------------------------------------------
  // Rendering

  /** Diagnostics: frames drawn and frames the video decoders dropped. */
  stats(): { renders: number; dropped: number; decoded: number } {
    let dropped = 0;
    let decoded = 0;
    for (const m of this.elements.values()) {
      if (m.el instanceof HTMLVideoElement) {
        const q = m.el.getVideoPlaybackQuality();
        dropped += q.droppedVideoFrames;
        decoded += q.totalVideoFrames;
      }
    }
    return { renders: this.renders, dropped, decoded };
  }

  private renders = 0;

  private renderFrame(t: number, playing: boolean): void {
    const comp = this.comp;
    if (!comp) return;
    this.renders++;
    const s = useEditor.getState();
    const p = s.project;
    const media = mediaMap(p);
    const plans = resolveScene(p, t, media);
    this.syncMedia(p, t, playing, plans, media);
    const scale = s.previewScale;
    comp.resize(p.settings.width * scale, p.settings.height * scale);
    // With motion blur the frame is the mean of several samples across the shutter (fewer while playing).
    const samples = hasMotionBlur(p) ? motionSamples(p, t, media, plans, scale, playing ? 8 : 16) : null;
    if (samples && samples.length > 1) comp.renderBlurred(samples.map((s) => buildItems(p, s, media, this, scale)), p.settings);
    else comp.render(buildItems(p, plans, media, this, scale), p.settings);
    feedScopes(comp.canvas, playing);
  }

  // -------------------------------------------------------------------------
  // Audio level metering (master bus, per channel)

  private meter: { analysers: AnalyserNode[]; buf: Float32Array<ArrayBuffer> } | null = null;

  /** Peak levels 0..1 of the left and right master channels. */
  levels(): [number, number] {
    const ctx = this.ensureAudio();
    if (!this.meter) {
      const split = ctx.createChannelSplitter(2);
      this.master!.connect(split);
      const analysers = [0, 1].map((i) => {
        const a = ctx.createAnalyser();
        a.fftSize = 1024;
        split.connect(a, i);
        return a;
      });
      this.meter = { analysers, buf: new Float32Array(1024) };
    }
    const { analysers, buf } = this.meter;
    return analysers.map((a) => {
      a.getFloatTimeDomainData(buf);
      let peak = 0;
      for (const v of buf) peak = Math.max(peak, Math.abs(v));
      return peak;
    }) as [number, number];
  }

  source(plan: LayerPlan, m: MediaAsset | undefined): TexSource | null {
    if (!m) return null;
    // Nothing is drawn of a file found missing or of a media without one (no frame of what was there).
    const rt = useEditor.getState().runtime[m.id];
    if (!playable(m, rt)) return null;
    const clip = plan.clip;
    if (clip.type === 'video') {
      const entry = this.elements.get(clip.id);
      // 'look': no frame of its own yet, the compositor draws what it keeps of the same file (or nothing).
      if (!entry || (entry.state !== 'ok' && entry.state !== 'look')) return null;
      const el = entry.el as HTMLVideoElement;
      return { key: `v:${clip.id}`, kind: 'element', el, width: el.videoWidth || m.width, height: el.videoHeight || m.height, version: 'dynamic' };
    }
    if (clip.type === 'image') {
      const pic = this.image(m, rt);
      const img = pic.img;
      if (pic.state !== 'ok' || !img.complete || img.naturalWidth === 0) return null;
      return { key: `i:${m.id}`, kind: 'element', el: img, width: img.naturalWidth, height: img.naturalHeight, version: img.src };
    }
    return null;
  }

  private image(m: MediaAsset, rt: MediaRuntime | undefined): Picture {
    const path = previewPath(m, rt, usePrefs.getState().useProxies);
    const url = mediaUrl(path);
    const was = this.images.get(m.id);
    if (was && was.src === url) return was;
    if (was) this.disposePicture(m.id);
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.decoding = 'async';
    const pic: Picture = { img, src: url, mediaId: m.id, state: 'look', status: rt?.status, looks: 0 };
    img.onload = () => this.requestRender();
    // A picture that does not load is not asked for again (until its file or its media's status changes).
    img.onerror = () => {
      if (this.images.get(m.id) !== pic || pic.state !== 'ok') return;
      pic.state = 'failed';
      pic.status = useEditor.getState().runtime[m.id]?.status;
      this.comp?.forget(`i:${m.id}`);
      this.requestRender();
    };
    this.images.set(m.id, pic);
    this.lookUp(pic, path, 'look', () => this.images.get(m.id) === pic, () => void (img.src = url), () => this.comp?.forget(`i:${m.id}`));
    return pic;
  }

  private disposePicture(mediaId: string): void {
    const pic = this.images.get(mediaId);
    if (!pic) return;
    pic.img.onload = null;
    pic.img.onerror = null;
    pic.img.removeAttribute('src');
    this.images.delete(mediaId);
    this.comp?.forget(`i:${mediaId}`);
  }

  /**
   * Looks for the file of an element or a picture before anything requests it ('look': its src is set once
   * the file is found), or before one kept from the project before is drawn again ('hold'). A file that is
   * not there is never requested (no 404, nothing for Chromium to retry) and nothing of it is drawn.
   */
  private lookUp(item: Tracked, path: string, state: 'look' | 'hold', current: () => boolean, found: () => void, lost: () => void): void {
    item.state = state;
    const look = ++item.looks;
    void fileThere(path).then((there) => {
      if (!current() || item.looks !== look) return;
      if (there) {
        item.state = 'ok';
        found();
      } else {
        item.state = 'gone';
        item.status = useEditor.getState().runtime[item.mediaId]?.status;
        lost();
      }
      this.requestRender();
    });
  }

  /**
   * Follows the media's runtime: an element whose file went missing goes with its cached frame; one
   * whose source changed (a proxy finished, a cache cleared) is made again; one whose file was not there,
   * or that failed, is tried again once its media's status changes (an analysis, a relink, back to ready).
   */
  private refreshSources(p: Project): void {
    const runtime = useEditor.getState().runtime;
    const useProxies = usePrefs.getState().useProxies;
    const media = mediaMap(p);
    for (const [clipId, entry] of this.elements) {
      const clip = p.tracks.flatMap((tr) => tr.clips).find((c) => c.id === clipId);
      const m = clip?.mediaId ? media.get(clip.mediaId) : undefined;
      if (!m) continue;
      const rt = runtime[m.id];
      if (!playable(m, rt)) this.dropElement(clipId);
      else if (mediaUrl(previewPath(m, rt, useProxies)) !== entry.src) this.dropElement(clipId, m);
      else if ((entry.state === 'gone' || entry.state === 'failed') && rt?.status !== entry.status) this.disposeElement(clipId);
    }
    for (const [mediaId, pic] of this.images) {
      const m = media.get(mediaId);
      if (!m) continue;
      const rt = runtime[m.id];
      if (!playable(m, rt) || mediaUrl(previewPath(m, rt, useProxies)) !== pic.src) this.disposePicture(mediaId);
      else if ((pic.state === 'gone' || pic.state === 'failed') && rt?.status !== pic.status) this.disposePicture(mediaId);
    }
  }

  /**
   * Another project was opened (loadProject starts the runtime afresh): every frame the compositor keeps
   * of a clip or a picture goes, so nothing of the project before stays on screen. An element (or a
   * picture) that a clip of the new project plays from the same URL is kept, as before, but drawn and
   * played only once its file is found again; every other one goes.
   */
  private projectLoaded(p: Project): void {
    this.comp?.forgetAll('v:', 'i:');
    this.framesOf.clear();
    const useProxies = usePrefs.getState().useProxies;
    const media = mediaMap(p);
    const clips = p.tracks.flatMap((tr) => tr.clips);
    for (const [clipId, entry] of this.elements) {
      const clip = clips.find((c) => c.id === clipId);
      const m = clip?.mediaId ? media.get(clip.mediaId) : undefined;
      const path = m && playable(m, undefined) ? previewPath(m, undefined, useProxies) : '';
      if (!m || !path || entry.state !== 'ok' || mediaUrl(path) !== entry.src) {
        this.disposeElement(clipId);
        continue;
      }
      entry.mediaId = m.id;
      entry.status = undefined;
      this.framesOf.set(clipId, fileOf(m));
      entry.wanted = null;
      this.lookUp(entry, path, 'hold', () => this.elements.get(clipId) === entry, () => this.steerWanted(entry), () => {
        stopLoading(entry.el);
        this.comp?.forget(`v:${clipId}`);
      });
    }
    for (const [mediaId, pic] of this.images) {
      const m = media.get(mediaId);
      const path = m && playable(m, undefined) ? previewPath(m, undefined, useProxies) : '';
      if (!path || pic.state !== 'ok' || mediaUrl(path) !== pic.src) {
        this.disposePicture(mediaId);
        continue;
      }
      pic.status = undefined;
      this.lookUp(pic, path, 'hold', () => this.images.get(mediaId) === pic, () => undefined, () => this.comp?.forget(`i:${mediaId}`));
    }
  }

  private element(clip: Clip, m: MediaAsset): MediaEl {
    const runtime = useEditor.getState().runtime[m.id];
    const path = previewPath(m, runtime, usePrefs.getState().useProxies);
    const src = mediaUrl(path);
    let entry = this.elements.get(clip.id);
    if (entry && entry.src !== src) {
      this.dropElement(clip.id, m);
      entry = undefined;
    }
    if (!entry) {
      // A video's sound on an audio track plays without decoding its picture.
      const el = document.createElement(m.kind === 'audio' || clip.type === 'audio' ? 'audio' : 'video');
      el.crossOrigin = 'anonymous';
      el.preload = 'auto';
      el.muted = false;
      if (el instanceof HTMLVideoElement) el.playsInline = true;
      el.addEventListener('seeked', () => this.requestRender());
      el.addEventListener('loadeddata', () => this.requestRender());
      this.host?.appendChild(el);
      let gain: GainNode | null = null;
      let eq: BiquadFilterNode[] = [];
      let comp: DynamicsCompressorNode | null = null;
      const ctx = this.ensureAudio();
      try {
        const node = ctx.createMediaElementSource(el);
        const band = (type: BiquadFilterType, freq: number) => {
          const f = ctx.createBiquadFilter();
          f.type = type;
          f.frequency.value = freq;
          f.gain.value = 0;
          return f;
        };
        eq = [band('lowshelf', AUDIO_FX.lowFreq), band('peaking', AUDIO_FX.midFreq), band('highshelf', AUDIO_FX.highFreq)];
        eq[1].Q.value = AUDIO_FX.midQ;
        comp = ctx.createDynamicsCompressor();
        gain = ctx.createGain();
        gain.gain.value = 0;
        node.connect(eq[0]).connect(eq[1]).connect(eq[2]).connect(comp).connect(gain).connect(this.master!);
      } catch (e) {
        console.warn('Audio routing failed', e);
      }
      const made: MediaEl = { el, src, wanted: null, gain, eq, comp, fxKey: '', lastUsed: performance.now(), clipId: clip.id, mediaId: m.id, state: 'look', status: runtime?.status, looks: 0 };
      entry = made;
      // An element that fails is stopped, so Chromium retries nothing, and nothing of the clip is drawn.
      el.addEventListener('error', () => {
        if (this.elements.get(clip.id) !== made || (made.state !== 'ok' && made.state !== 'hold')) return;
        made.state = 'failed';
        made.looks++;
        made.status = useEditor.getState().runtime[made.mediaId]?.status;
        stopLoading(el);
        this.comp?.forget(`v:${clip.id}`);
        this.requestRender();
      });
      this.elements.set(clip.id, made);
      // The frame the compositor keeps for the clip stays only while the clip shows that same file.
      const was = this.framesOf.get(clip.id);
      if (was && !sameFile(was, m)) this.comp?.forget(`v:${clip.id}`);
      this.framesOf.set(clip.id, fileOf(m));
      const found = () => {
        el.src = src;
        this.steerWanted(made);
      };
      this.lookUp(made, path, 'look', () => this.elements.get(clip.id) === made, found, () => this.comp?.forget(`v:${clip.id}`));
    }
    return entry;
  }

  private disposeElement(clipId: string): void {
    const entry = this.elements.get(clipId);
    if (!entry) return;
    entry.el.pause();
    entry.gain?.disconnect();
    entry.el.removeAttribute('src');
    entry.el.load();
    entry.el.remove();
    this.elements.delete(clipId);
  }

  /** Disposes a clip's element and drops its cached frame, unless `now` is the same file (a proxy swapped in, the same bytes moved). */
  private dropElement(clipId: string, now?: MediaAsset): void {
    this.disposeElement(clipId);
    const was = this.framesOf.get(clipId);
    if (now && was && sameFile(was, now)) return;
    this.framesOf.delete(clipId);
    this.comp?.forget(`v:${clipId}`);
  }

  private applyAudioFx(entry: MediaEl, clip: Clip): void {
    const fx = clip.audioFx;
    const key = `${fx.low}|${fx.mid}|${fx.high}|${fx.compressor}`;
    if (key === entry.fxKey || entry.eq.length !== 3) return;
    entry.fxKey = key;
    entry.eq[0].gain.value = fx.low;
    entry.eq[1].gain.value = fx.mid;
    entry.eq[2].gain.value = fx.high;
    const c = entry.comp;
    if (c) {
      // Threshold 0 dB with ratio 1 leaves the signal untouched.
      c.threshold.value = fx.compressor ? AUDIO_FX.compThresholdDb : 0;
      c.ratio.value = fx.compressor ? AUDIO_FX.compRatio : 1;
      c.knee.value = fx.compressor ? AUDIO_FX.compKneeDb : 0;
      c.attack.value = AUDIO_FX.compAttack;
      c.release.value = AUDIO_FX.compRelease;
    }
  }

  private setGain(entry: MediaEl, value: number): void {
    if (!entry.gain || !this.audioCtx) return;
    const g = entry.gain.gain;
    if (Math.abs(g.value - value) < 1e-4) return;
    g.setTargetAtTime(value, this.audioCtx.currentTime, 0.012);
  }

  private syncMedia(p: Project, t: number, playing: boolean, plans: LayerPlan[], media: Map<string, MediaAsset>): void {
    const now = performance.now();
    const fps = p.settings.fps;
    const wanted = new Map<string, Want>();
    const solo = soloActive(p);
    const runtime = useEditor.getState().runtime;

    for (const plan of plans) {
      const c = plan.clip;
      if (c.type !== 'video' || !c.mediaId) continue;
      const m = media.get(c.mediaId);
      // Template slots are drawn as placeholders, with nothing to play; so is nothing of a file found
      // missing or of a media whose address was taken out (path ''): no element, nothing requested.
      if (m && playable(m, runtime[m.id])) wanted.set(c.id, { clip: c, m, sourceTime: plan.sourceTime, active: true, gain: 0, local: plan.localTime });
    }
    for (const track of p.tracks) {
      for (const c of track.clips) {
        if (!c.mediaId || (c.type !== 'video' && c.type !== 'audio' && c.type !== 'image')) continue;
        const m = media.get(c.mediaId);
        if (!m || !playable(m, runtime[m.id])) continue;
        const soon = playing && c.start > t && c.start - t < PRELOAD_AHEAD;
        if (c.type === 'image') {
          // A photo that starts soon is loaded now, so that its first frame is not black. Only a drawn one is decoded.
          // A hidden track is not drawn, so its photos are not loaded.
          if (soon && !track.hidden) this.image(m, runtime[m.id]);
          continue;
        }
        const inside = t >= c.start && t < clipEnd(c);
        if (inside && clipHasAudio(c, media)) {
          const local = t - c.start;
          const w = wanted.get(c.id);
          const gain = clipGain(c, track, local, solo);
          if (w) w.gain = gain;
          else {
            // Held before the file's end only when its length is known, as core/scene.ts does for pictures: a file
            // of unknown length (duration 0) would be sent back to its start over and over while it plays.
            const raw = Math.max(0, sourceTimeAt(c, local));
            const st = m.duration > 0 ? Math.min(raw, Math.max(0, m.duration - 0.5 / fps)) : raw;
            wanted.set(c.id, { clip: c, m, sourceTime: st, active: true, gain, local });
          }
        } else if (soon && !wanted.has(c.id)) {
          wanted.set(c.id, { clip: c, m, sourceTime: c.in, active: false, gain: 0, local: 0 });
        }
      }
    }

    for (const w of wanted.values()) {
      const entry = this.element(w.clip, w.m);
      entry.lastUsed = now;
      this.applyAudioFx(entry, w.clip);
      if (entry.state === 'ok') {
        this.steer(entry, w, playing, fps);
        continue;
      }
      // Its file is being looked for (or is not there): it is steered as this frame wants once it is found.
      entry.wanted = { w, playing, fps };
      if (!entry.el.paused) entry.el.pause();
      this.setGain(entry, 0);
    }

    // Park everything else and free long-idle elements.
    const idle: MediaEl[] = [];
    for (const [id, entry] of this.elements) {
      if (wanted.has(id)) continue;
      if (!entry.el.paused) entry.el.pause();
      this.setGain(entry, 0);
      entry.wanted = null;
      idle.push(entry);
    }
    if (idle.length > MAX_IDLE_ELEMENTS) {
      idle.sort((a, b) => a.lastUsed - b.lastUsed);
      for (const e of idle.slice(0, idle.length - MAX_IDLE_ELEMENTS)) this.disposeElement(e.clipId);
    }
    for (const e of idle) if (now - e.lastUsed > 30000) this.disposeElement(e.clipId);
  }

  /** Brings a playing element to what the timeline wants of it: rate, position, playing or paused, and gain. */
  private steer(entry: MediaEl, w: Want, playing: boolean, fps: number): void {
    const el = entry.el;
    // A file of unknown length (duration 0: a live recording kept as it is) ends where it ends: once its element
    // has played to that end, a timeline still past it leaves it there, silent. play() would start an ended
    // element again from its beginning, and the take's first moments would play over the rest of its clip.
    if (w.active && !(w.m.duration > 0) && el.ended && w.sourceTime >= el.currentTime - (playing ? 0.3 : 0.5 / fps)) {
      if (!el.paused) el.pause();
      this.setGain(entry, 0);
      return;
    }
    if (w.active) {
      const curved = hasCurve(w.clip);
      let rate = Math.min(16, Math.max(0.0625, curved ? speedAt(w.clip, w.local) : w.clip.speed));
      if (curved && playing && !el.paused && !el.seeking) {
        // Along a speed curve the element is steered: a little faster when it lags, slower when it leads.
        const lead = el.currentTime - w.sourceTime;
        rate = Math.min(16, Math.max(0.0625, rate * (1 - Math.max(-0.25, Math.min(0.25, lead * 3)))));
      }
      if (curved ? Math.abs(el.playbackRate - rate) > 0.004 * rate : el.playbackRate !== rate) el.playbackRate = rate;
      if (playing) {
        const drift = Math.abs(el.currentTime - w.sourceTime);
        if (el.paused) {
          if (drift > 0.04) el.currentTime = w.sourceTime;
          void el.play().catch(() => undefined);
        } else if (drift > 0.3 && !el.seeking) {
          el.currentTime = w.sourceTime;
        }
        this.setGain(entry, w.gain);
      } else {
        if (!el.paused) el.pause();
        if (!el.seeking && Math.abs(el.currentTime - w.sourceTime) > 0.5 / fps) el.currentTime = w.sourceTime;
        this.setGain(entry, 0);
      }
    } else {
      if (!el.paused) el.pause();
      if (!el.seeking && Math.abs(el.currentTime - w.sourceTime) > 0.1) el.currentTime = w.sourceTime;
      this.setGain(entry, 0);
    }
  }

  /**
   * An element whose file was just found: given what the last frame wanted of it, it starts as it would have
   * when made with its src at once (the position set right after the src, before it loads).
   */
  private steerWanted(entry: MediaEl): void {
    const want = entry.wanted;
    entry.wanted = null;
    if (want && this.elements.get(entry.clipId) === entry) this.steer(entry, want.w, want.playing, want.fps);
  }

  // -------------------------------------------------------------------------
  // Snapshot of the current frame at full project resolution.

  async snapshot(): Promise<Blob | null> {
    const s = useEditor.getState();
    const p = s.project;
    const canvas = document.createElement('canvas');
    const comp = new Compositor(canvas, { preserve: true });
    try {
      comp.resize(p.settings.width, p.settings.height);
      const media = mediaMap(p);
      const plans = resolveScene(p, s.playhead, media);
      const samples = hasMotionBlur(p) ? motionSamples(p, s.playhead, media, plans, 1, 32) : null;
      if (samples && samples.length > 1) comp.renderBlurred(samples.map((x) => buildItems(p, x, media, this, 1, 'snap:')), p.settings);
      else comp.render(buildItems(p, plans, media, this, 1, 'snap:'), p.settings);
      return await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    } finally {
      comp.dispose();
    }
  }
}

export const player = new Player();
