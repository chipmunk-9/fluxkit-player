/**
 * FluxKit player façade.
 *
 *   const player = new FluxKit('#stage', { decoder: 'auto' });
 *   await player.load('https://example.com/live/stream.flv');
 *
 * The player wires a Source (container + transport) into a Timeline, a
 * Segmenter, and a Renderer (MSE or WebCodecs), and exposes playback controls
 * plus typed events.
 */
import type {
  AudioTrackInfo,
  FluxKitOptions,
  LoadOptions,
  PlayerEvents,
  PlayerStats,
  Protocol,
  Renderer,
  Sample,
  SourceContext,
  SubtitleTrackInfo,
  Track,
  VideoTrack,
} from './types';
import { FluxKitError } from './types';
import { detectProtocol, resolveOptions, type ResolvedOptions } from './config';
import { Emitter } from './utils/events';
import { Logger } from './utils/log';
import { deferred, withTimeout, type Deferred } from './utils/async';
import { Timeline } from './pipeline/timeline';
import { Segmenter } from './pipeline/segmenter';
import { StreamSource } from './source/stream';
import { HlsSource } from './source/hls';
import type { MediaSourceLike } from './types';
import { MseRenderer } from './render/mse';
import { WebCodecsRenderer, isWebCodecsSupported } from './render/webcodecs';
import { SoftwareRenderer } from './render/software';
import { ControlBar } from './ui/controls';
import { SubtitleRenderer } from './render/subtitles';
import { mimeTypeCandidatesFor } from './remux/fmp4';

declare const __FLUXKIT_VERSION__: string;

export const VERSION = typeof __FLUXKIT_VERSION__ === 'undefined' ? '0.0.0-dev' : __FLUXKIT_VERSION__;

function sameBytes(a?: Uint8Array, b?: Uint8Array): boolean {
  if (a === b) return true;
  if (!a || !b || a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sameTrackConfig(a: Track, b: Track): boolean {
  if (a.kind !== b.kind || a.codec !== b.codec || a.timescale !== b.timescale) return false;
  if (!sameBytes(a.codecPrivate, b.codecPrivate)) return false;
  if (a.kind === 'video' && b.kind === 'video') {
    return a.width === b.width && a.height === b.height;
  }
  if (a.kind === 'audio' && b.kind === 'audio') {
    return a.sampleRate === b.sampleRate && a.channels === b.channels;
  }
  return false;
}

const EMPTY_STATS: PlayerStats = {
  bytesReceived: 0,
  kbps: 0,
  protocol: 'flv',
  decoder: 'none',
  hardwareAcceleration: 'unknown',
  fps: 0,
  decodedVideoFrames: 0,
  droppedVideoFrames: 0,
  decodedAudioFrames: 0,
  audioPeak: 0,
  audioState: 'none',
  audioVolume: 1,
  audioPath: 'none',
  decodeWorker: false,
  bufferAhead: 0,
  latency: 0,
  variantBandwidth: 0,
  live: false,
  droppedAudioFrames: 0,
};

interface Stage {
  container: HTMLElement;
  video: HTMLVideoElement;
  canvas: HTMLCanvasElement;
  created: HTMLElement[];
}

function createStage(target: HTMLElement | string): Stage {
  const element = typeof target === 'string' ? document.querySelector<HTMLElement>(target) : target;
  if (!element) throw new FluxKitError('ELEMENT_NOT_FOUND', `element not found: ${String(target)}`);

  const video = element instanceof HTMLVideoElement ? element : null;
  const canvas = element instanceof HTMLCanvasElement ? element : null;
  const container = video || canvas ? (element.parentElement ?? element) : element;
  const created: HTMLElement[] = [];

  if (getComputedStyle(container).position === 'static') container.style.position = 'relative';

  const videoEl = video ?? document.createElement('video');
  if (!video) {
    videoEl.style.cssText = 'display:block;width:100%;height:100%;background:#000;object-fit:contain';
    videoEl.setAttribute('playsinline', '');
    videoEl.preload = 'auto';
    container.appendChild(videoEl);
    created.push(videoEl);
  }
  videoEl.playsInline = true;
  if (!videoEl.style.objectFit) videoEl.style.objectFit = 'contain';

  const canvasEl = canvas ?? document.createElement('canvas');
  if (!canvas) {
    canvasEl.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:none;background:#000';
    container.appendChild(canvasEl);
    created.push(canvasEl);
  }
  canvasEl.style.position = 'absolute';
  canvasEl.style.inset = '0';

  return { container, video: videoEl, canvas: canvasEl, created };
}

function bufferedContains(buffered: TimeRanges, time: number, tolerance = 0.25): boolean {
  for (let i = 0; i < buffered.length; i++) {
    if (time >= buffered.start(i) - tolerance && time <= buffered.end(i) + tolerance) return true;
  }
  return false;
}

export class FluxKit {
  static readonly version = VERSION;

  static isSupported(): boolean {
    if (typeof window === 'undefined') return false;
    return typeof MediaSource !== 'undefined' || isWebCodecsSupported();
  }

  private readonly options: ResolvedOptions;
  private readonly logger: Logger;
  private readonly emitter = new Emitter<PlayerEvents>();
  private readonly stage: Stage;
  private readonly video: HTMLVideoElement;
  private readonly canvas: HTMLCanvasElement;

  private readonly tracks = new Map<number, Track>();
  private readonly timeline: Timeline;
  private readonly segmenter: Segmenter;

  private source: MediaSourceLike | null = null;
  private renderer: Renderer | null = null;
  private rendererPromise: Promise<void> | null = null;
  private lastRendererError: Error | null = null;

  private url = '';
  private protocol: Protocol = 'flv';
  private live = false;
  private startMs = 0;
  private nativeMode = false;
  private loadId = 0;
  private destroyed = false;
  private preBuffer: Sample[] = [];
  private readyDeferred: Deferred<void> | null = null;
  private readonly switchAttempts = new Set<Protocol>();
  private pendingSeek: number | null = null;

  private statsTimer = 0;
  private lastStats: PlayerStats = EMPTY_STATS;
  private bytes = 0;
  private lastBytes = 0;
  private lastStatsAt = 0;
  private lastFrames = 0;
  private lastFpsAt = 0;
  private lastWidth = 0;
  private lastHeight = 0;
  private audioOnlyTimer = 0;
  private wcPaused = false;
  private sourcePaused = false;
  private controlsUI: ControlBar | null = null;
  private stopped = false;
  private lastUrl = '';
  private lastDuration = 0;
  private loading = false;
  private playbackRateValue = 1;
  private hasStarted = false;
  private preferredAudioId?: string;
  private preferredBandwidth: number | null = null;
  private activeSubtitleId: string | null = null;
  private previewPending = false;
  private previewDeferred: Deferred<void> | null = null;
  private primingPreview = false;
  private probingNative = false;
  private autoplayForLoad = true;
  private seekShield: HTMLDivElement | null = null;
  private seekShieldUrl: string | null = null;
  private seekShieldTimer = 0;
  private subtitleRenderer: SubtitleRenderer | null = null;
  private pipVideo: HTMLVideoElement | null = null;
  private pipStream: MediaStream | null = null;
  private reconnectAttempts = 0;
  private reconnectTimer = 0;
  private reconnectResetTimer = 0;
  private recorder: MediaRecorder | null = null;
  private recordedChunks: Blob[] = [];
  private recordingDone: Deferred<Blob | null> | null = null;

  constructor(target: HTMLElement | string, options: FluxKitOptions = {}) {
    this.options = resolveOptions(options);
    this.logger = new Logger(this.options.logLevel, this.options.logger, (level, message) =>
      this.emitter.emit('log', { level, message }),
    );
    this.stage = createStage(target);
    this.video = this.stage.video;
    this.canvas = this.stage.canvas;

    this.video.muted = this.options.muted;
    this.video.loop = this.options.loop;
    this.video.volume = this.options.volume;
    this.video.playsInline = true;

    this.timeline = new Timeline(this.tracks);
    this.segmenter = new Segmenter({
      durationMs: this.options.segmentDuration,
      onSegment: (track, samples) => this.renderer?.write(track, samples),
      getTrack: (id) => this.tracks.get(id),
    });

    this.bindVideoEvents();

    if (this.options.controls.enabled) {
      this.video.controls = false;
      this.controlsUI = new ControlBar(this, this.stage.container, this.options.controls);
    }
  }

  /* ---------------------------------------------------------------- */
  /* Public API                                                        */
  /* ---------------------------------------------------------------- */

  on<K extends keyof PlayerEvents>(type: K, listener: (event: PlayerEvents[K]) => void): () => void {
    return this.emitter.on(type, listener);
  }

  once<K extends keyof PlayerEvents>(type: K, listener: (event: PlayerEvents[K]) => void): () => void {
    return this.emitter.once(type, listener);
  }

  off<K extends keyof PlayerEvents>(type: K, listener: (event: PlayerEvents[K]) => void): void {
    this.emitter.off(type, listener);
  }

  get videoElement(): HTMLVideoElement {
    return this.video;
  }

  get canvasElement(): HTMLCanvasElement {
    return this.canvas;
  }

  get currentProtocol(): Protocol {
    return this.protocol;
  }

  /** Tracks discovered so far (video + audio). */
  get mediaTracks(): Track[] {
    return [...this.tracks.values()];
  }

  get isLive(): boolean {
    return this.live;
  }

  get decoderMode(): string {
    return this.renderer?.mode ?? (this.nativeMode ? 'native' : 'none');
  }

  get stats(): PlayerStats {
    return this.lastStats;
  }

  /** Current playback position in milliseconds. */
  get currentTime(): number {
    if (this.nativeMode || this.renderer?.mode === 'mse') {
      return (Number.isFinite(this.video.currentTime) ? this.video.currentTime : 0) * 1000;
    }
    if (this.renderer instanceof WebCodecsRenderer) return this.renderer.currentTime * 1000;
    if (this.renderer instanceof SoftwareRenderer) return this.renderer.currentTime * 1000;
    return 0;
  }

  /** Duration in milliseconds; Infinity for live streams. */
  get duration(): number {
    if (this.stopped) return this.lastDuration;
    if (this.live) return Infinity;
    if (this.nativeMode || this.renderer?.mode === 'mse') {
      const mediaDuration = this.video.duration;
      if (Number.isFinite(mediaDuration)) return mediaDuration * 1000;
    }
    if (!this.live && this.source && typeof this.source.duration === 'number') {
      return this.source.duration * 1000;
    }
    return Infinity;
  }

  get paused(): boolean {
    if (this.stopped) return true;
    if (this.nativeMode || this.renderer?.mode === 'mse') return this.video.paused;
    if (this.renderer?.mode === 'webcodecs' || this.renderer?.mode === 'software') return this.wcPaused;
    return true;
  }

  get volume(): number {
    return this.video.volume;
  }

  get muted(): boolean {
    return this.video.muted;
  }

  get isRecording(): boolean {
    return this.recorder !== null;
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  get isLoading(): boolean {
    return this.loading;
  }

  get playbackRate(): number {
    return this.playbackRateValue;
  }

  setVolume(volume: number): void {
    const v = Math.min(1, Math.max(0, volume));
    this.video.volume = v;
    this.renderer?.setVolume?.(this.video.muted ? 0 : v);
  }

  setMuted(muted: boolean): void {
    this.video.muted = muted;
    // WebCodecs / software / G.711 audio does not go through the <video>
    // element, so keep the renderer's audio gain in sync.
    this.renderer?.setVolume?.(muted ? 0 : this.video.volume);
    if (!muted) this.renderer?.resumeAudio?.();
  }

  /** Applies to the next load(). */
  setDecoderMode(mode: FluxKitOptions['decoder']): void {
    this.options.decoder = mode ?? 'auto';
  }

  /** Applies to the next load(). */
  setNativeFallback(enabled: boolean): void {
    this.options.allowNativeFallback = enabled;
  }

  /** Enable/disable the WASM software decoding fallback. */
  setSoftDecode(enabled: boolean): void {
    this.options.softDecode.enabled = enabled;
  }

  async load(url: string, options: LoadOptions = {}): Promise<void> {
    if (this.destroyed) throw new FluxKitError('DESTROYED', 'this player has been destroyed');

    // A new stream invalidates any canvas PiP capture stream.
    this.cleanupPip();
    const loadId = ++this.loadId;
    const sameUrl = url === this.url;
    if (!sameUrl) {
      this.cancelReconnect();
      this.reconnectAttempts = 0;
      this.hasStarted = false;
      this.preferredAudioId = undefined;
      this.preferredBandwidth = null;
      this.activeSubtitleId = null;
      this.subtitleRenderer?.destroy();
      this.subtitleRenderer = null;
    } else {
      this.clearReconnectTimer();
    }
    this.stopInternal();
    this.stopped = false;
    this.lastUrl = url;
    this.autoplayForLoad = options.autoplay ?? this.options.autoplay;
    this.previewPending = options.previewFirstFrame ?? this.options.previewFirstFrame;
    this.previewDeferred = this.previewPending ? deferred<void>() : null;
    this.video.playbackRate = this.playbackRateValue;
    this.setLoading(true, url);
    this.url = url;
    this.startMs = options.startTime ?? 0;
    this.live = false;
    this.nativeMode = false;
    this.wcPaused = false;
    this.sourcePaused = false;
    this.pendingSeek = this.startMs > 0 ? this.startMs : null;
    this.switchAttempts.clear();
    this.tracks.clear();
    this.preBuffer = [];
    this.timeline.setStart(this.startMs);
    this.readyDeferred = deferred<void>();
    this.lastStats = { ...EMPTY_STATS, protocol: this.protocol };
    this.bytes = 0;
    this.lastBytes = 0;

    this.protocol = this.options.protocol !== 'auto' ? this.options.protocol : detectProtocol(url);

    this.logger.info(`loading ${this.protocol} ${url}`);

    if (this.shouldUseNative()) {
      try {
        await this.startNative(loadId);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        this.setLoading(false);
        this.emitter.emit('error', error);
        this.readyDeferred?.reject(error);
        throw error;
      }
    } else {
      this.source = this.createSource(this.protocol, this.startMs, loadId);
      this.live = this.source.live;
      this.lastStats.live = this.live;
      try {
        await this.source.start();
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        this.emitter.emit('error', error);
        this.readyDeferred.reject(error);
      }
    }

    try {
      await withTimeout(this.readyDeferred.promise, Math.max(15_000, this.options.timeout), 'first frame');
    } catch (err) {
      if (loadId === this.loadId) throw err;
    }

    if (this.previewPending && loadId === this.loadId) {
      await this.showFirstFramePreview();
    }
  }

  async play(): Promise<void> {
    if (this.destroyed) return;
    if (this.stopped) {
      if (this.lastUrl) await this.load(this.lastUrl, { autoplay: false, previewFirstFrame: false });
    }
    if (this.nativeMode || this.renderer?.mode === 'mse') {
      this.renderer?.setPaused?.(false);
      this.renderer?.resumeAudio?.();
      try {
        await this.video.play();
      } catch (err) {
        this.emitter.emit(
          'error',
          new FluxKitError('AUTOPLAY_BLOCKED', 'playback was blocked; call play() from a user gesture', err),
        );
      }
      return;
    }
    if (this.renderer?.mode === 'webcodecs' || this.renderer?.mode === 'software') {
      this.wcPaused = false;
      this.renderer.setPaused?.(false);
      await this.renderer.resumeAudio?.();
      this.emitter.emit('play', undefined);
    }
  }

  pause(): void {
    if (this.stopped) return;
    if (this.nativeMode || this.renderer?.mode === 'mse') {
      this.video.pause();
      this.renderer?.setPaused?.(true);
      return;
    }
    if (this.renderer?.mode === 'webcodecs' || this.renderer?.mode === 'software') {
      this.wcPaused = true;
      this.renderer.setPaused?.(true);
      if (!this.primingPreview) this.emitter.emit('pause', undefined);
    }
  }

  /** Capture the current frame as an image Blob. */
  async snapshot(type = 'image/png', quality = 0.95): Promise<Blob> {
    const renderer = this.renderer;
    if (renderer && (renderer.mode === 'webcodecs' || renderer.mode === 'software')) {
      if (this.canvas.width < 2 || this.canvas.height < 2) {
        throw new FluxKitError('SNAPSHOT_NOT_READY', 'no frame has been rendered yet');
      }
      return canvasToBlob(this.canvas, type, quality);
    }

    const video = this.video;
    if (!video.videoWidth || !video.videoHeight) {
      throw new FluxKitError('SNAPSHOT_NOT_READY', 'no frame has been rendered yet');
    }
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new FluxKitError('SNAPSHOT_FAILED', '2d canvas is not available');
    try {
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    } catch (err) {
      throw new FluxKitError('SNAPSHOT_BLOCKED', 'the video is tainted by a cross-origin source', err);
    }
    return canvasToBlob(canvas, type, quality);
  }

  /** Start recording the current stream to WebM (video + audio when available). */
  startRecording(options: { mimeType?: string; videoBitsPerSecond?: number } = {}): void {
    if (this.recorder) return;
    if (typeof MediaRecorder === 'undefined') {
      throw new FluxKitError('RECORD_UNSUPPORTED', 'MediaRecorder is not available');
    }
    const stream = this.buildRecordingStream();
    if (!stream) throw new FluxKitError('RECORD_UNSUPPORTED', 'no capturable video/audio stream');

    const mimeType = options.mimeType ?? pickRecordingMime();
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(stream, {
        ...(mimeType ? { mimeType } : {}),
        ...(options.videoBitsPerSecond ? { videoBitsPerSecond: options.videoBitsPerSecond } : {}),
      });
    } catch (err) {
      throw new FluxKitError('RECORD_UNSUPPORTED', 'MediaRecorder rejected the stream', err);
    }

    this.recordedChunks = [];
    const done = deferred<Blob | null>();
    this.recordingDone = done;
    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) this.recordedChunks.push(event.data);
    };
    recorder.onstop = () => {
      const blob = new Blob(this.recordedChunks, { type: recorder.mimeType || mimeType || 'video/webm' });
      this.recordedChunks = [];
      this.recorder = null;
      done.resolve(blob);
    };
    recorder.onerror = () => {
      this.recorder = null;
      done.resolve(null);
    };
    recorder.start(1000);
    this.recorder = recorder;
  }

  async stopRecording(): Promise<Blob | null> {
    const recorder = this.recorder;
    if (!recorder) return null;
    if (recorder.state === 'inactive') {
      this.recorder = null;
      return null;
    }
    const done = this.recordingDone;
    try {
      recorder.stop();
    } catch {
      this.recorder = null;
      return null;
    }
    return done ? done.promise : null;
  }

  private buildRecordingStream(): MediaStream | null {
    const renderer = this.renderer;
    const streams: MediaStream[] = [];

    const videoStream = renderer?.captureStream?.();
    if (videoStream) streams.push(videoStream);
    else if (this.nativeMode) {
      const video = this.video as HTMLVideoElement & {
        captureStream?: () => MediaStream;
        mozCaptureStream?: () => MediaStream;
      };
      const captured = video.captureStream?.() ?? video.mozCaptureStream?.();
      if (captured) streams.push(captured);
    }

    const audioStream = renderer?.captureAudioStream?.();
    if (audioStream) streams.push(audioStream);

    const tracks: MediaStreamTrack[] = [];
    let hasAudio = false;
    for (const stream of streams) {
      for (const track of stream.getTracks()) {
        if (track.kind === 'audio') {
          if (hasAudio) continue;
          hasAudio = true;
        }
        tracks.push(track);
      }
    }
    return tracks.length > 0 ? new MediaStream(tracks) : null;
  }

  /** Jump back to the live edge (MSE buffer or a fresh live load). */
  async seekToLive(): Promise<void> {
    if (!this.live) return;
    if (this.nativeMode || this.renderer?.mode === 'mse') {
      const buffered = this.video.buffered;
      if (buffered.length > 0) {
        const target = Math.max(0, buffered.end(buffered.length - 1) - 0.1);
        this.video.currentTime = target;
        this.emitter.emit('seeked', { time: target * 1000 });
        return;
      }
    }
    await this.load(this.lastUrl || this.url, { autoplay: true });
  }

  /** Playback rate for native/MSE and canvas (WebCodecs / software) renderers. */
  setPlaybackRate(rate: number): void {
    const value = Math.min(4, Math.max(0.25, Number.isFinite(rate) ? rate : 1));
    this.playbackRateValue = value;
    if (this.nativeMode || this.renderer?.mode === 'mse') this.video.playbackRate = value;
    this.renderer?.setPlaybackRate?.(value);
  }

  /** Available HLS alternate audio tracks. */
  get audioTracks(): AudioTrackInfo[] {
    return this.source instanceof HlsSource ? this.source.audioTracks : [];
  }

  /** Available HLS subtitle renditions. */
  get subtitleTracks(): SubtitleTrackInfo[] {
    const tracks = this.source instanceof HlsSource ? this.source.subtitleTracks : [];
    return tracks.map((track) => ({ ...track, active: track.id === this.activeSubtitleId }));
  }

  /** Switch to another HLS alternate audio track (restarts at the current time). */
  async selectAudioTrack(id: string): Promise<void> {
    if (!(this.source instanceof HlsSource)) {
      throw new FluxKitError('AUDIO_TRACKS_UNSUPPORTED', 'audio track selection is only available for HLS');
    }
    const track = this.source.audioTracks.find((item) => item.id === id);
    if (!track || track.active) return;
    this.preferredAudioId = id;
    await this.restartAt(this.live ? 0 : this.currentTime, !this.live);
    const active = this.audioTracks.find((item) => item.active)?.id ?? null;
    this.logger.info(`audio track: ${active ?? 'none'}`);
    this.emitter.emit('audiochange', { id: active });
  }

  /** Enable a WebVTT subtitle rendition, or disable subtitles with null. */
  selectSubtitleTrack(id: string | null): void {
    if (!(this.source instanceof HlsSource)) {
      throw new FluxKitError('SUBTITLES_UNSUPPORTED', 'subtitle selection is only available for HLS');
    }
    const track = id ? this.source.subtitleTracks.find((item) => item.id === id) : null;
    if (id && !track) return;
    this.activeSubtitleId = track?.id ?? null;
    this.subtitleRenderer?.destroy();
    this.subtitleRenderer = null;
    if (track?.uri) {
      const renderer = new SubtitleRenderer(this.stage.container, {
        getTime: () => this.currentTime,
        live: this.live,
        timeout: this.options.timeout,
        onError: (err) =>
          this.emitter.emit('error', new FluxKitError('SUBTITLES_FAILED', 'subtitle playlist failed', err)),
      });
      this.subtitleRenderer = renderer;
      void renderer.load(track.uri, this.options.headers);
    }
    this.logger.info(`subtitles: ${track?.label ?? 'off'}`);
    this.emitter.emit('subtitlechange', { id: this.activeSubtitleId });
  }

  /**
   * Select an HLS variant by bandwidth (bits/second), or 'auto' to resume ABR.
   * The switch happens on a segment boundary for HLS; other protocols are a no-op.
   */
  setQuality(bandwidth: number | 'auto'): void {
    this.preferredBandwidth = bandwidth === 'auto' ? null : bandwidth;
    if (!this.source?.setQuality) {
      this.emitter.emit(
        'error',
        new FluxKitError('QUALITY_UNSUPPORTED', 'quality selection is only available for HLS'),
      );
      return;
    }
    this.source.setQuality(bandwidth);
  }

  async togglePictureInPicture(): Promise<void> {
    const video = this.video as HTMLVideoElement & {
      requestPictureInPicture?: () => Promise<PictureInPictureWindow>;
    };
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
        this.cleanupPip();
        return;
      }

      const canvasMode = this.renderer?.mode === 'webcodecs' || this.renderer?.mode === 'software';
      if (canvasMode) {
        const stream = this.buildRecordingStream();
        if (!stream) throw new FluxKitError('PIP_UNSUPPORTED', 'canvas capture is not available');
        const pip = document.createElement('video');
        pip.muted = true;
        pip.playsInline = true;
        pip.srcObject = stream;
        pip.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;pointer-events:none;';
        document.body.appendChild(pip);
        this.pipVideo = pip;
        this.pipStream = stream;
        pip.addEventListener('leavepictureinpicture', () => this.cleanupPip(), { once: true });
        await new Promise<void>((resolve, reject) => {
          if (pip.readyState >= 1) return resolve();
          const timer = window.setTimeout(() => reject(new Error('PiP video metadata timeout')), 5000);
          pip.addEventListener(
            'loadedmetadata',
            () => {
              window.clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
        await pip.play();
        const request = (
          pip as HTMLVideoElement & {
            requestPictureInPicture?: () => Promise<PictureInPictureWindow>;
          }
        ).requestPictureInPicture;
        if (!request) throw new FluxKitError('PIP_UNSUPPORTED', 'Picture-in-Picture is not available');
        await request.call(pip);
      } else if (video.requestPictureInPicture) {
        await video.requestPictureInPicture();
      } else {
        throw new FluxKitError('PIP_UNSUPPORTED', 'Picture-in-Picture is not available');
      }
    } catch (err) {
      this.cleanupPip();
      this.emitter.emit('error', new FluxKitError('PIP_FAILED', 'Picture-in-Picture failed', err));
    }
  }

  private cleanupPip(): void {
    const video = this.pipVideo;
    const stream = this.pipStream;
    this.pipVideo = null;
    this.pipStream = null;
    if (video) {
      try {
        video.pause();
      } catch {
        // ignore
      }
      video.srcObject = null;
      video.remove();
    }
    if (stream) for (const track of stream.getTracks()) track.stop();
  }

  private setLoading(loading: boolean, url?: string): void {
    if (this.loading === loading) return;
    this.loading = loading;
    this.emitter.emit('loading', { loading, url });
  }

  async toggleFullscreen(): Promise<void> {
    const element = this.stage.container;
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await element.requestFullscreen?.();
    } catch (err) {
      this.emitter.emit('error', new FluxKitError('FULLSCREEN_FAILED', 'fullscreen request failed', err));
    }
  }

  async seek(ms: number): Promise<void> {
    if (!Number.isFinite(ms) || ms < 0) return;

    if (this.nativeMode) {
      this.video.currentTime = ms / 1000;
      this.emitter.emit('seeked', { time: ms });
      return;
    }

    if (this.renderer?.mode === 'mse') {
      const target = ms / 1000;
      if (bufferedContains(this.video.buffered, target)) {
        this.video.currentTime = target;
        this.emitter.emit('seeked', { time: ms });
        return;
      }
      if (!this.live && this.protocol === 'hls') {
        this.pendingSeek = ms;
        void this.showSeekShield();
        await this.restartAt(ms);
        return;
      }
    } else if (!this.live && this.protocol === 'hls') {
      // WebCodecs / software canvas: restart the HLS source at the target time.
      this.pendingSeek = ms;
      void this.showSeekShield();
      await this.restartAt(ms);
      this.hideSeekShield();
      this.emitter.emit('seeked', { time: ms });
      return;
    }

    this.emitter.emit(
      'error',
      new FluxKitError('SEEK_UNSUPPORTED', 'this stream cannot be seeked outside the buffered range'),
    );
  }

  /** Tear down the current stream but keep the player reusable. */
  stop(): void {
    this.cancelReconnect();
    this.cleanupPip();
    this.subtitleRenderer?.destroy();
    this.subtitleRenderer = null;
    this.activeSubtitleId = null;
    const duration = this.duration;
    this.lastDuration = Number.isFinite(duration) ? duration : 0;
    this.stopped = true;
    this.setLoading(false);
    this.loadId++;
    this.stopInternal();
    // Resolve rather than reject: a load()/restartAt() wait may already have
    // returned (or be between awaits), and rejecting here would surface as an
    // unhandled "playback stopped" promise from the stop button.
    this.readyDeferred?.resolve();
    this.readyDeferred = null;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.cancelReconnect();
    this.cleanupPip();
    this.subtitleRenderer?.destroy();
    this.subtitleRenderer = null;
    this.stopInternal();
    this.readyDeferred?.resolve();
    this.readyDeferred = null;
    this.controlsUI?.destroy();
    this.controlsUI = null;
    this.emitter.removeAll();
    for (const el of this.stage.created) el.remove();
  }

  /* ---------------------------------------------------------------- */
  /* Pipeline                                                          */
  /* ---------------------------------------------------------------- */

  private shouldUseNative(): boolean {
    if (this.options.decoder === 'native') return true;
    return this.protocol === 'hls' && this.options.hls.mode === 'native';
  }

  private createSource(protocol: Protocol, startMs: number, loadId = this.loadId): MediaSourceLike {
    const ctx = this.buildSourceContext(loadId);
    switch (protocol) {
      case 'hls':
        return new HlsSource(
          this.url,
          this.options,
          ctx,
          startMs,
          this.preferredAudioId,
          this.preferredBandwidth ?? undefined,
        );
      default:
        return new StreamSource(protocol, this.url, this.options, ctx, this.options.live);
    }
  }

  private onTracks(incoming: Track[]): void {
    let changed = false;
    for (const track of incoming) {
      const previous = this.tracks.get(track.id);
      if (!previous) {
        this.tracks.set(track.id, track);
        changed = true;
      } else if (!sameTrackConfig(previous, track)) {
        this.tracks.set(track.id, track);
        changed = true;
      }
    }
    if (!changed) return;

    const tracks = [...this.tracks.values()];
    this.emitMetadata(tracks);

    if (!this.renderer && !this.rendererPromise) {
      if (tracks.some((t) => t.kind === 'video')) {
        this.clearAudioOnlyTimer();
        void this.startRenderer();
      } else {
        // Audio-only stream: give video a moment to show up before committing.
        if (!this.audioOnlyTimer) {
          this.audioOnlyTimer = window.setTimeout(() => {
            this.audioOnlyTimer = 0;
            if (!this.renderer && this.tracks.size > 0) void this.startRenderer();
          }, 2000);
        }
      }
      return;
    }

    if (this.renderer) void this.renderer.attach(tracks);
  }

  private emitMetadata(tracks: Track[]): void {
    const video = tracks.find((t): t is VideoTrack => t.kind === 'video');
    if (!video) return;
    if (video.width === this.lastWidth && video.height === this.lastHeight) return;
    this.lastWidth = video.width;
    this.lastHeight = video.height;
    this.emitter.emit('metadata', {
      width: video.width,
      height: video.height,
      duration: Number.isFinite(this.duration) ? this.duration / 1000 : undefined,
      live: this.live,
    });
  }

  private async startRenderer(): Promise<void> {
    if (this.rendererPromise) return;
    const loadId = this.loadId;
    this.rendererPromise = this.createRenderer(loadId)
      .catch((err) => this.onSourceError(err instanceof Error ? err : new Error(String(err))))
      .finally(() => {
        this.rendererPromise = null;
      });
    await this.rendererPromise;
  }

  private async createRenderer(loadId: number): Promise<void> {
    const tracks = [...this.tracks.values()];
    if (tracks.length === 0) return;

    let renderer: Renderer | null = null;
    const mode = this.options.decoder;
    const mseSupports = (track: Track): boolean => {
      try {
        return mimeTypeCandidatesFor(track).some((mime) => MediaSource.isTypeSupported(mime));
      } catch {
        return false;
      }
    };
    const videoTrack = tracks.find((t) => t.kind === 'video');
    // Unsupported audio (e.g. G.711) is fine: MseRenderer plays it through a
    // Web Audio side channel. Only the video track must be MSE-compatible.
    const canMse =
      typeof MediaSource !== 'undefined' &&
      mode !== 'webcodecs' &&
      mode !== 'software' &&
      mode !== 'native' &&
      (videoTrack ? mseSupports(videoTrack) : tracks.some(mseSupports));

    if (canMse) {
      try {
        const mse = new MseRenderer(this.video, {
          live: this.live,
          liveBufferTarget: this.options.liveBufferTarget,
          onError: (err) => this.emitter.emit('error', err),
        });
        await mse.attach(tracks);
        renderer = mse;
        this.logger.info('decoder: MSE');
      } catch (err) {
        this.lastRendererError = err instanceof Error ? err : new Error(String(err));
        this.logger.warn(`MSE unavailable: ${this.lastRendererError.message}`);
      }
    }

    if (!renderer && (mode === 'auto' || mode === 'webcodecs')) {
      if (isWebCodecsSupported()) {
        try {
          const webcodecs = new WebCodecsRenderer(
            {
              hardwareAcceleration: this.options.hardwareAcceleration,
              fit: this.options.webcodecs.fit,
              volume: this.options.volume,
              onError: (err) => this.emitter.emit('error', err),
              onFirstFrame: (width, height) => this.onFirstFrame(width, height, loadId),
            },
            this.canvas,
          );
          await webcodecs.attach(tracks);
          renderer = webcodecs;
          this.video.muted = true;
          this.logger.info('decoder: WebCodecs');
        } catch (err) {
          this.lastRendererError = err instanceof Error ? err : new Error(String(err));
          this.logger.warn(`WebCodecs unavailable: ${this.lastRendererError.message}`);
        }
      }
    }

    // Native HEVC (Safari, Edge/Chrome with the OS HEVC codec) is dramatically
    // faster than the WASM fallback. Try it before software decoding when the
    // browser says it can play the codec.
    if (
      !renderer &&
      mode === 'auto' &&
      this.protocol === 'mp4' &&
      this.options.allowNativeFallback &&
      videoTrack?.codec === 'hevc' &&
      mimeTypeCandidatesFor(videoTrack).some((mime) => this.video.canPlayType(mime) !== '')
    ) {
      this.logger.info('native HEVC available; using native playback');
      this.probingNative = true;
      try {
        await this.startNative(loadId);
        return;
      } catch (err) {
        this.logger.warn(`native HEVC failed: ${String(err)}`);
        this.lastRendererError = err instanceof Error ? err : new Error(String(err));
        this.stopPipeline();
      } finally {
        this.probingNative = false;
      }
    }

    if (!renderer && (mode === 'auto' || mode === 'software') && this.options.softDecode.enabled) {
      if (tracks.some((t) => t.kind === 'video')) {
        try {
          const software = new SoftwareRenderer(
            {
              fit: this.options.webcodecs.fit,
              live: this.live,
              volume: this.options.volume,
              maxDecodeAhead: this.options.softDecode.maxDecodeAhead,
              dropLateFrames: this.options.softDecode.dropLateFrames,
              loaders: this.options.softDecode.loaders,
              worker: this.options.softDecode.worker,
              modules: this.options.softDecode.modules,
              onError: (err) => this.emitter.emit('error', err),
              onWarning: (message) => this.logger.warn(message),
              onFirstFrame: (width, height) => this.onFirstFrame(width, height, loadId),
            },
            this.canvas,
          );
          await software.attach(tracks);
          renderer = software;
          this.video.muted = true;
          this.logger.info(`decoder: software (${software.decoderName})`);
        } catch (err) {
          this.lastRendererError = err instanceof Error ? err : new Error(String(err));
          this.logger.warn(`software decode unavailable: ${this.lastRendererError.message}`);
        }
      }
    }

    if (!renderer) {
      if (
        this.options.allowNativeFallback &&
        (this.protocol === 'mp4' || this.protocol === 'hls' || this.protocol === 'native')
      ) {
        this.logger.warn('falling back to native playback');
        await this.startNative(loadId);
        return;
      }
      throw (
        this.lastRendererError ?? new FluxKitError('NO_DECODER', 'no decoder is available for this stream')
      );
    }

    if (loadId !== this.loadId) {
      renderer.destroy();
      return;
    }

    this.renderer = renderer;
    if (renderer.mode === 'mse') this.video.playbackRate = this.playbackRateValue;
    renderer.setPlaybackRate?.(this.playbackRateValue);
    this.showRenderer(renderer.mode);

    // Tracks may have arrived while the renderer was being created.
    const allTracks = [...this.tracks.values()];
    await renderer.attach(allTracks);

    this.setLoading(false);
    this.hasStarted = true;
    this.onReconnected();
    this.emitter.emit('ready', { tracks: allTracks, protocol: this.protocol, decoder: renderer.mode });
    const video = allTracks.find((t): t is VideoTrack => t.kind === 'video');
    if (video) this.emitter.emit('metadata', { width: video.width, height: video.height, live: this.live });

    const pending = this.preBuffer;
    this.preBuffer = [];
    for (const sample of pending) this.segmenter.push(sample);

    this.readyDeferred?.resolve();
    this.startStats();

    if (this.autoplayForLoad && !this.previewPending) this.safeAutoplay();
  }

  private onSample(sample: Sample): void {
    const track = this.tracks.get(sample.trackId);
    if (!track) return;
    const normalized = this.timeline.normalize(sample);

    if (!this.renderer) {
      if (this.preBuffer.length < 4000) this.preBuffer.push(normalized);
      return;
    }
    this.segmenter.push(normalized);
  }

  private onSourceEnd(): void {
    this.segmenter.flush();
    this.renderer?.endOfStream?.();

    if ((this.renderer?.mode === 'webcodecs' || this.renderer?.mode === 'software') && !this.live) {
      const loadId = this.loadId;
      const renderer = this.renderer;
      const started = Date.now();
      const check = window.setInterval(() => {
        if (this.destroyed || this.stopped || this.loadId !== loadId || this.renderer !== renderer) {
          window.clearInterval(check);
          return;
        }
        const pending =
          renderer instanceof WebCodecsRenderer
            ? renderer.framesPending
            : renderer instanceof SoftwareRenderer
              ? renderer.framesPending
              : 0;
        if (pending > 0 && Date.now() - started < 10_000) return;
        window.clearInterval(check);
        this.emitter.emit('ended', undefined);
      }, 200);
    }
  }

  private onSourceError(err: Error): void {
    if (this.destroyed) return;
    this.hideSeekShield();

    if (err instanceof FluxKitError && err.code === 'SWITCH_PROTOCOL') {
      const detail = err.detail as { protocol?: Protocol } | undefined;
      const next = detail?.protocol;
      if (next && !this.switchAttempts.has(next)) {
        this.switchAttempts.add(next);
        this.logger.info(`content-type says ${next}; retrying`);
        void this.switchProtocol(next);
        return;
      }
    }

    if (this.tryNativeFallback(err)) return;

    if (this.shouldReconnect(err)) {
      this.logger.warn(`live stream interrupted: ${err.message}`);
      this.scheduleReconnect();
      return;
    }

    this.setLoading(false);
    this.logger.error(err.message);
    this.emitter.emit('error', err);
    this.readyDeferred?.reject(err);
  }

  private shouldReconnect(err?: Error): boolean {
    if (!this.options.autoReconnect) return false;
    if (!this.live || !this.hasStarted || this.stopped || this.destroyed) return false;
    if (this.reconnectAttempts >= this.options.retry.maxRetries) return false;

    if (err instanceof FluxKitError) {
      if (err.code === 'HTTP_STATUS') {
        const status = (err.detail as { status?: number } | undefined)?.status ?? 0;
        if (status >= 400 && status < 500 && status !== 408 && status !== 429) return false;
      }
      if (
        err.code.startsWith('MSE_') ||
        err.code.startsWith('WEBCODECS_') ||
        err.code === 'NO_DECODER' ||
        err.code === 'MP4_MOOV_AT_END' ||
        err.code === 'HLS_ENCRYPTED' ||
        err.code === 'HLS_KEY_FAILED' ||
        err.code === 'HLS_KEY_INVALID' ||
        err.code === 'HLS_DECRYPT_FAILED' ||
        err.code === 'HLS_DECRYPT_UNSUPPORTED' ||
        err.code === 'HLS_AUDIO_FAILED' ||
        err.code === 'UNSUPPORTED_AUDIO' ||
        err.code === 'SOFT_PROFILE_UNSUPPORTED'
      ) {
        return false;
      }
    }
    return true;
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.stopped || this.destroyed) return;

    const max = this.options.retry.maxRetries;
    if (this.reconnectAttempts >= max) {
      this.setLoading(false);
      this.emitter.emit(
        'error',
        new FluxKitError('RECONNECT_FAILED', 'live stream lost and reconnect attempts were exhausted'),
      );
      return;
    }

    const attempt = ++this.reconnectAttempts;
    const delay = Math.min(this.options.retry.delay * 2 ** (attempt - 1), this.options.retry.maxDelay);
    this.emitter.emit('reconnecting', { attempt, max, delay });
    this.setLoading(true, this.url);

    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = 0;
      if (this.stopped || this.destroyed) return;
      void this.load(this.url).catch(() => {
        // onSourceError schedules the next attempt.
      });
    }, delay);
  }

  private onReconnected(): void {
    if (this.reconnectAttempts === 0) return;
    this.emitter.emit('reconnected', undefined);
    window.clearTimeout(this.reconnectResetTimer);
    this.reconnectResetTimer = window.setTimeout(() => {
      this.reconnectAttempts = 0;
    }, 5000);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = 0;
    }
  }

  private cancelReconnect(): void {
    this.clearReconnectTimer();
    if (this.reconnectResetTimer) {
      window.clearTimeout(this.reconnectResetTimer);
      this.reconnectResetTimer = 0;
    }
  }

  private tryNativeFallback(err: Error): boolean {
    if (!this.options.allowNativeFallback) return false;
    if (this.nativeMode) return false;
    if (this.protocol !== 'mp4' && this.protocol !== 'hls') return false;

    const code = err instanceof FluxKitError ? err.code : '';
    const recoverable = [
      'MP4_MOOV_AT_END',
      'MSE_UNSUPPORTED_CODEC',
      'MSE_APPEND_ERROR',
      'WEBCODECS_UNSUPPORTED',
      'WEBCODECS_CONFIG_FAILED',
      'SOFT_DECODER_MISSING',
      'SOFT_DECODER_NO_CONFIG',
      'SOFT_PROFILE_UNSUPPORTED',
      'SOFT_DECODE_FAILED',
      'NO_DECODER',
    ].includes(code);
    if (!recoverable) return false;

    this.logger.warn(`decoder failed (${code}); falling back to native playback`);
    void this.startNative(this.loadId).catch((fallbackErr) => {
      this.onSourceError(fallbackErr instanceof Error ? fallbackErr : new Error(String(fallbackErr)));
    });
    return true;
  }

  private async switchProtocol(protocol: Protocol): Promise<void> {
    const loadId = this.loadId;
    this.stopPipeline();
    this.tracks.clear();
    this.preBuffer = [];
    this.timeline.setStart(this.startMs);
    this.readyDeferred = deferred<void>();
    this.protocol = protocol;
    this.source = this.createSource(protocol, this.startMs, loadId);
    this.live = this.source.live;
    try {
      await this.source.start();
      await this.readyDeferred.promise;
    } catch (err) {
      if (loadId === this.loadId) this.onSourceError(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private async restartAt(ms: number, seek = true): Promise<void> {
    const loadId = this.loadId;
    this.cleanupPip();
    this.stopPipeline();
    this.tracks.clear();
    this.preBuffer = [];
    this.startMs = ms;
    this.timeline.setStart(ms);
    this.readyDeferred = deferred<void>();
    this.lastWidth = 0;
    this.lastHeight = 0;

    this.source = new HlsSource(
      this.url,
      this.options,
      this.buildSourceContext(loadId),
      ms,
      this.preferredAudioId,
      this.preferredBandwidth ?? undefined,
    );
    this.live = this.source.live;
    try {
      await this.source.start();
      await this.readyDeferred.promise;
      if (seek && loadId === this.loadId) {
        // MSE seeks through the pendingSeek path; canvas renderers already
        // start their clock at `ms` and must not keep a stale pending seek.
        this.pendingSeek = this.renderer?.mode === 'mse' ? ms : null;
      }
    } catch (err) {
      this.onSourceError(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private buildSourceContext(loadId = this.loadId): SourceContext {
    const current = (): boolean => loadId === this.loadId && !this.destroyed;
    return {
      onTracks: (tracks) => {
        if (current()) this.onTracks(tracks);
      },
      onSample: (sample) => {
        if (current()) this.onSample(sample);
      },
      onEnd: () => {
        if (current()) this.onSourceEnd();
      },
      onError: (err) => {
        if (current()) this.onSourceError(err);
      },
      onWarning: (message) => {
        if (current()) this.logger.warn(message);
      },
      onDiscontinuity: () => {
        if (current()) this.timeline.markDiscontinuity();
      },
      getRendererMode: () => this.renderer?.mode ?? 'none',
      onVariantChange: (bandwidth) => {
        if (!current()) return;
        this.logger.info(`HLS variant: ${Math.round(bandwidth / 1000)} kbps`);
        this.emitter.emit('qualitychange', { bandwidth });
      },
      getBufferAhead: () => this.bufferAhead,
      getCurrentTime: () => this.currentTime / 1000,
      onBytes: (bytes) => {
        if (current()) this.bytes += bytes;
      },
      onLive: (live) => {
        if (!current()) return;
        this.live = live;
        this.lastStats.live = live;
      },
    };
  }

  private async startNative(loadId: number): Promise<void> {
    this.stopPipeline();
    this.nativeMode = true;
    this.showRenderer('native');
    this.video.src = this.url;
    this.video.playbackRate = this.playbackRateValue;
    this.video.load();

    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(
        () => finish(new FluxKitError('NATIVE_TIMEOUT', 'native playback did not start')),
        Math.max(15_000, this.options.timeout),
      );
      const onLoaded = () => finish();
      const onError = () => finish(new FluxKitError('NATIVE_FAILED', 'native playback failed'));
      const finish = (err?: Error) => {
        window.clearTimeout(timer);
        this.video.removeEventListener('loadedmetadata', onLoaded);
        this.video.removeEventListener('error', onError);
        if (err) reject(err);
        else resolve();
      };
      this.video.addEventListener('loadedmetadata', onLoaded);
      this.video.addEventListener('error', onError);
    });

    if (loadId !== this.loadId) return;

    this.setLoading(false);
    this.hasStarted = true;
    this.onReconnected();
    this.emitter.emit('ready', { tracks: [], protocol: this.protocol, decoder: 'native' });
    this.emitter.emit('metadata', {
      width: this.video.videoWidth,
      height: this.video.videoHeight,
      duration: Number.isFinite(this.video.duration) ? this.video.duration : undefined,
      live: this.live,
    });
    this.readyDeferred?.resolve();
    this.startStats();
    if (this.autoplayForLoad && !this.previewPending) this.safeAutoplay();
  }

  private safeAutoplay(): void {
    if (this.renderer?.mode === 'webcodecs') {
      void this.play();
      return;
    }
    void this.video.play().catch((err) => {
      this.logger.info(`autoplay blocked: ${String(err)}`);
    });
  }

  /* ---------------------------------------------------------------- */
  /* Stats / events                                                    */
  /* ---------------------------------------------------------------- */

  private startStats(): void {
    if (this.statsTimer) return;
    this.lastStatsAt = performance.now();
    this.lastFpsAt = performance.now();
    this.lastFrames = this.renderer?.stats.decodedVideoFrames ?? 0;
    this.lastStats = { ...EMPTY_STATS, protocol: this.protocol };
    this.statsTimer = window.setInterval(() => this.updateStats(), 1000);
  }

  private get bufferAhead(): number {
    if (this.nativeMode) {
      const b = this.video.buffered;
      for (let i = 0; i < b.length; i++) {
        if (b.start(i) <= this.video.currentTime && b.end(i) >= this.video.currentTime) {
          return b.end(i) - this.video.currentTime;
        }
      }
      return 0;
    }
    if (this.renderer instanceof MseRenderer) return this.renderer.bufferAhead;
    if (this.renderer instanceof WebCodecsRenderer) return this.renderer.backlogSeconds;
    if (this.renderer instanceof SoftwareRenderer) return this.renderer.backlogSeconds;
    return 0;
  }

  private skipMseGap(): void {
    if (this.renderer?.mode !== 'mse' || this.live || this.stopped || this.paused) return;
    const video = this.video;
    if (video.seeking || video.readyState < 2) return;
    const t = video.currentTime;
    const ranges = video.buffered;
    for (let i = 0; i < ranges.length - 1; i++) {
      const end = ranges.end(i);
      const next = ranges.start(i + 1);
      if (t < end - 0.1 || next <= end + 0.2) continue;
      // A missing segment leaves an MSE gap. Jump it instead of freezing on
      // the last decodable frame; keep the old frame on screen meanwhile.
      void this.showSeekShield();
      try {
        video.currentTime = next + 0.02;
      } catch {
        // ignore
      }
      return;
    }
  }

  private updateStats(): void {
    if (this.destroyed) return;
    const now = performance.now();
    const rendererStats = this.renderer?.stats ?? {
      decodedVideoFrames: 0,
      droppedVideoFrames: 0,
      decodedAudioFrames: 0,
      audioPeak: 0,
      audioState: 'none',
      audioVolume: 0,
      audioPath: 'none',
    };

    const dt = Math.max(0.001, (now - this.lastFpsAt) / 1000);
    const fps = Math.max(0, (rendererStats.decodedVideoFrames - this.lastFrames) / dt);
    this.lastFrames = rendererStats.decodedVideoFrames;
    this.lastFpsAt = now;

    const bitrateDt = Math.max(0.001, (now - this.lastStatsAt) / 1000);
    const kbps = ((this.bytes - this.lastBytes) * 8) / 1000 / bitrateDt;
    this.lastBytes = this.bytes;
    this.lastStatsAt = now;

    this.skipMseGap();
    const bufferAhead = this.bufferAhead;

    this.lastStats = {
      bytesReceived: this.bytes,
      kbps: Math.round(kbps),
      protocol: this.protocol,
      decoder: this.decoderMode,
      hardwareAcceleration:
        this.renderer instanceof WebCodecsRenderer
          ? this.renderer.acceleration
          : this.renderer?.mode === 'software'
            ? 'software'
            : this.renderer?.mode === 'mse'
              ? 'preferred'
              : 'unknown',
      videoCodec: this.findCodec('video'),
      audioCodec: this.findCodec('audio'),
      width: this.lastWidth || this.video.videoWidth || undefined,
      height: this.lastHeight || this.video.videoHeight || undefined,
      fps: Math.round(fps * 10) / 10,
      decodedVideoFrames: rendererStats.decodedVideoFrames,
      droppedVideoFrames: rendererStats.droppedVideoFrames,
      decodedAudioFrames: rendererStats.decodedAudioFrames,
      audioPeak: rendererStats.audioPeak,
      audioState: rendererStats.audioState,
      audioVolume: rendererStats.audioVolume,
      audioPath: rendererStats.audioPath,
      decodeWorker: this.renderer instanceof SoftwareRenderer ? this.renderer.usingWorker : false,
      bufferAhead,
      latency: this.live ? bufferAhead : 0,
      variantBandwidth: this.source?.variantBandwidth ?? 0,
      live: this.live,
      droppedAudioFrames: 0,
    };
    this.emitter.emit('stats', this.lastStats);

    if (this.renderer instanceof MseRenderer) {
      this.renderer.trimOld(this.live ? 30 : 60);
    }

    if (
      (this.renderer instanceof WebCodecsRenderer || this.renderer instanceof SoftwareRenderer) &&
      !this.live
    ) {
      const backlog = this.renderer.backlogSeconds;
      if (backlog > 10 && !this.sourcePaused) {
        this.source?.pause?.();
        this.sourcePaused = true;
      } else if (backlog < 4 && this.sourcePaused) {
        this.source?.resume?.();
        this.sourcePaused = false;
      }
    }

    if (this.live && this.options.catchUp && this.renderer?.mode === 'mse') {
      const target = this.options.liveBufferTarget;
      if (bufferAhead > target * 2) this.video.playbackRate = 1.06;
      else if (bufferAhead < target) this.video.playbackRate = 1;
    }

    if (this.pendingSeek !== null && !this.nativeMode) {
      const target = this.pendingSeek / 1000;
      if (this.renderer?.mode === 'mse') {
        const buffered = this.video.buffered;
        for (let i = 0; i < buffered.length; i++) {
          const start = buffered.start(i);
          const end = buffered.end(i);
          if (target >= start - 0.5 && target <= end + 0.5) {
            // A restart can put the first sample a few ms after the requested
            // time; seeking before buffered.start() leaves the video stalled.
            this.video.currentTime = Math.max(start + 0.01, Math.min(target, end - 0.02));
            this.hideSeekShield();
            this.emitter.emit('seeked', { time: this.pendingSeek });
            this.pendingSeek = null;
            break;
          }
        }
      }
    }
  }

  private findCodec(kind: 'video' | 'audio'): string | undefined {
    for (const track of this.tracks.values()) {
      if (track.kind !== kind) continue;
      if (track.kind === 'video') return track.codec === 'hevc' ? 'HEVC' : 'H.264';
      if (track.codec === 'aac') return 'AAC';
      if (track.codec === 'g711a') return 'G.711 A-law';
      if (track.codec === 'g711u') return 'G.711 μ-law';
      return track.codec.toUpperCase();
    }
    return undefined;
  }

  private bindVideoEvents(): void {
    this.video.addEventListener('play', () => {
      if (!this.primingPreview) this.emitter.emit('play', undefined);
    });
    this.video.addEventListener('pause', () => {
      if (!this.primingPreview) this.emitter.emit('pause', undefined);
    });
    this.video.addEventListener('seeked', () => {
      if (this.seekShield) this.hideSeekShield();
    });
    this.video.addEventListener('waiting', () => this.skipMseGap());
    this.video.addEventListener('stalled', () => this.skipMseGap());
    this.video.addEventListener('ended', () => {
      if (this.options.loop && !this.live) {
        this.video.currentTime = 0;
        void this.video.play();
        return;
      }
      this.emitter.emit('ended', undefined);
    });
    this.video.addEventListener('error', () => {
      if (this.nativeMode && !this.probingNative) {
        this.emitter.emit(
          'error',
          new FluxKitError('MEDIA_ERROR', 'the media element reported an error', this.video.error),
        );
      }
    });
    this.video.addEventListener('loadedmetadata', () => {
      if (this.nativeMode) {
        this.emitter.emit('metadata', {
          width: this.video.videoWidth,
          height: this.video.videoHeight,
          duration: Number.isFinite(this.video.duration) ? this.video.duration : undefined,
          live: this.live,
        });
      }
    });
  }

  private showRenderer(mode: Renderer['mode']): void {
    if (mode === 'webcodecs' || mode === 'software') {
      this.canvas.style.display = 'block';
      this.video.style.display = 'none';
      return;
    }
    this.canvas.style.display = 'none';
    this.video.style.display = 'block';
  }

  private clearAudioOnlyTimer(): void {
    if (this.audioOnlyTimer) {
      window.clearTimeout(this.audioOnlyTimer);
      this.audioOnlyTimer = 0;
    }
  }

  private stopPipeline(): void {
    if (this.recorder) {
      try {
        this.recorder.stop();
      } catch {
        // ignore
      }
      this.recorder = null;
    }
    this.sourcePaused = false;
    this.source?.stop();
    this.source = null;
    this.renderer?.destroy();
    this.renderer = null;
    this.rendererPromise = null;
    this.clearAudioOnlyTimer();
    if (this.statsTimer) {
      window.clearInterval(this.statsTimer);
      this.statsTimer = 0;
    }
    try {
      this.video.pause();
      this.video.removeAttribute('src');
      this.video.load();
    } catch {
      // ignore
    }
    this.nativeMode = false;
  }

  /** Keep the last decoded frame visible while an HLS seek reloads the source. */
  private async showSeekShield(): Promise<void> {
    if (this.seekShield || this.destroyed) return;
    const loadId = this.loadId;
    try {
      const blob = await this.snapshot('image/jpeg', 0.85);
      if (loadId !== this.loadId || this.destroyed || this.seekShield) return;
      const url = URL.createObjectURL(blob);
      const shield = document.createElement('div');
      shield.className = 'fk-seek-shield';
      shield.setAttribute('aria-hidden', 'true');
      shield.style.cssText =
        'position:absolute;inset:0;z-index:25;background:#000 center/contain no-repeat;pointer-events:none;opacity:1;transition:opacity .18s ease';
      shield.style.backgroundImage = `url("${url}")`;
      this.stage.container.appendChild(shield);
      this.seekShield = shield;
      this.seekShieldUrl = url;
      this.seekShieldTimer = window.setTimeout(() => this.hideSeekShield(), 15_000);
    } catch {
      // No frame to freeze (for example before the first decoded frame).
    }
  }

  private hideSeekShield(): void {
    if (this.seekShieldTimer) {
      window.clearTimeout(this.seekShieldTimer);
      this.seekShieldTimer = 0;
    }
    const shield = this.seekShield;
    const url = this.seekShieldUrl;
    this.seekShield = null;
    this.seekShieldUrl = null;
    if (shield) {
      shield.style.opacity = '0';
      window.setTimeout(() => {
        shield.remove();
        if (url) URL.revokeObjectURL(url);
      }, 200);
    } else if (url) {
      URL.revokeObjectURL(url);
    }
  }

  private onFirstFrame(width: number, height: number, loadId?: number): void {
    if (loadId !== undefined && loadId !== this.loadId) return;
    this.emitter.emit('loaded', { width, height });
    if (!this.previewPending) return;
    this.previewPending = false;
    this.primingPreview = true;
    try {
      this.pause();
    } finally {
      this.primingPreview = false;
    }
    this.previewDeferred?.resolve();
    this.previewDeferred = null;
  }

  /**
   * MSE/native need a short muted play to force the compositor to present the
   * first frame; pause as soon as the first frame callback arrives.
   */
  private async showFirstFramePreview(): Promise<void> {
    const loadId = this.loadId;
    if (this.renderer?.mode === 'webcodecs' || this.renderer?.mode === 'software') {
      try {
        if (this.previewDeferred) {
          await withTimeout(this.previewDeferred.promise, 5000, 'first frame preview');
        }
      } catch {
        this.previewPending = false;
      }
      return;
    }
    if (!this.nativeMode && this.renderer?.mode !== 'mse') {
      this.previewPending = false;
      return;
    }

    const video = this.video;
    const wasMuted = video.muted;
    this.primingPreview = true;
    try {
      video.muted = true;
      await video.play();
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          resolve();
        };
        const timer = window.setTimeout(finish, 1000);
        const callback = (
          video as HTMLVideoElement & {
            requestVideoFrameCallback?: (cb: () => void) => number;
          }
        ).requestVideoFrameCallback;
        if (callback) callback.call(video, finish);
        else window.setTimeout(finish, 80);
      });
      // Let the compositor present the frame before pausing; pausing in the
      // requestVideoFrameCallback can leave the video element black.
      await new Promise<void>((resolve) => window.setTimeout(resolve, 100));
      video.pause();
    } catch {
      try {
        video.pause();
      } catch {
        // ignore
      }
    } finally {
      video.muted = wasMuted;
      this.primingPreview = false;
      if (loadId === this.loadId) {
        this.previewPending = false;
        this.previewDeferred?.resolve();
        this.previewDeferred = null;
      }
    }
  }

  private stopInternal(): void {
    this.hideSeekShield();
    this.previewPending = false;
    this.previewDeferred?.resolve();
    this.previewDeferred = null;
    this.stopPipeline();
    this.segmenter.flush();
  }
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    try {
      canvas.toBlob(
        (blob) =>
          blob ? resolve(blob) : reject(new FluxKitError('SNAPSHOT_FAILED', 'canvas.toBlob returned null')),
        type,
        quality,
      );
    } catch (err) {
      reject(new FluxKitError('SNAPSHOT_FAILED', 'could not export the canvas', err));
    }
  });
}

function pickRecordingMime(): string {
  const candidates = [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm',
    'video/mp4;codecs=avc1',
    'video/mp4',
  ];
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return 'video/webm';
  }
  return candidates.find((type) => MediaRecorder.isTypeSupported(type)) ?? '';
}

export default FluxKit;
