/**
 * WebCodecs renderer.
 *
 * Decodes H.264 / H.265 with `VideoDecoder` (hardware accelerated when the
 * browser agrees) and AAC with `AudioDecoder`, presenting video to a canvas
 * and audio through Web Audio. This path exists because MSE does not expose
 * HEVC everywhere (notably Chrome on Linux/Windows without the codec pack),
 * while WebCodecs often can still use the platform decoder.
 */
import type { AudioTrack, Renderer, RendererStats, Sample, Track, VideoTrack } from '../types';
import { FluxKitError } from '../types';
import { avcCodecString } from '../codec/h264';
import { hevcCodecCandidates } from '../codec/h265';
import { AudioOutput } from './audio';

const g = globalThis as any;

export interface WebCodecsOptions {
  hardwareAcceleration: 'no-preference' | 'prefer-hardware' | 'prefer-software';
  fit: 'contain' | 'cover' | 'fill';
  volume: number;
  onError?: (err: Error) => void;
  onFirstFrame?: (width: number, height: number) => void;
}

export function isWebCodecsSupported(): boolean {
  return typeof g.VideoDecoder !== 'undefined' && typeof g.EncodedVideoChunk !== 'undefined';
}

export class WebCodecsRenderer implements Renderer {
  readonly mode = 'webcodecs' as const;

  private videoDecoder: any = null;
  private readonly audio: AudioOutput;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D | null = null;

  private frames: any[] = [];
  private videoBacklog: Array<{ track: VideoTrack; sample: Sample }> = [];
  private rafId = 0;
  private paused = false;
  private anchored = false;
  private anchorWall = 0;
  private anchorMedia = 0;
  private rate = 1;

  private decodedVideo = 0;
  private droppedVideo = 0;
  private hardware: 'preferred' | 'software' | 'unknown' = 'unknown';
  private firstFrameReported = false;
  private destroyed = false;

  constructor(
    private readonly options: WebCodecsOptions,
    canvas?: HTMLCanvasElement,
  ) {
    this.canvas = canvas ?? document.createElement('canvas');
    this.canvas.style.width = '100%';
    this.canvas.style.height = '100%';
    this.canvas.style.display = 'block';
    this.ctx = this.canvas.getContext('2d', { alpha: false, desynchronized: true });
    this.audio = new AudioOutput({ volume: options.volume, onError: options.onError });
  }

  get stats(): RendererStats {
    return {
      decodedVideoFrames: this.decodedVideo,
      droppedVideoFrames: this.droppedVideo,
      decodedAudioFrames: this.audio.decodedFrames,
      audioPeak: this.audio.peak,
      audioState: this.audio.state,
      audioVolume: this.audio.volumeLevel,
      audioPath: this.audio.configured ? 'webaudio' : 'none',
    };
  }

  /** Presentation time in seconds (0 until the first frame is anchored). */
  get currentTime(): number {
    return this.anchored ? this.mediaTime() : 0;
  }

  get framesPending(): number {
    return this.frames.length + this.videoBacklog.length;
  }

  get acceleration(): 'preferred' | 'software' | 'unknown' {
    return this.hardware;
  }

  get element(): HTMLCanvasElement {
    return this.canvas;
  }

  captureStream(): MediaStream | null {
    const canvas = this.canvas as HTMLCanvasElement & { captureStream?: (fps?: number) => MediaStream };
    return typeof canvas.captureStream === 'function' ? canvas.captureStream(30) : null;
  }

  captureAudioStream(): MediaStream | null {
    return this.audio.captureStream();
  }

  async attach(tracks: Track[]): Promise<void> {
    const video = tracks.find((t): t is VideoTrack => t.kind === 'video');
    if (video && !this.videoDecoder) await this.configureVideo(video);
    const audio = tracks.find((t): t is AudioTrack => t.kind === 'audio');
    if (audio && !this.audio.configured) this.audio.configure(audio);
  }

  private async configureVideo(track: VideoTrack): Promise<void> {
    const Ctor = g.VideoDecoder;
    if (!Ctor) throw new FluxKitError('WEBCODECS_UNAVAILABLE', 'WebCodecs VideoDecoder is not available');

    const codecs =
      track.codec === 'hevc' ? hevcCodecCandidates(track.codecPrivate) : [avcCodecString(track.codecPrivate)];

    // Chrome reports 'prefer-hardware' as unsupported when the machine has no
    // hardware decoder, even though a software decoder exists. Try the
    // preference first, then fall back to letting the UA decide. Also try
    // canonical HEVC codec strings: some platforms reject the exact hvcC
    // constraint suffix while supporting the same profile/level.
    const candidates: Record<string, unknown>[] = [];
    for (const codec of codecs) {
      const base: Record<string, unknown> = {
        codec,
        description: track.codecPrivate,
        optimizeForLatency: true,
      };
      if (this.options.hardwareAcceleration !== 'no-preference') {
        candidates.push({ ...base, hardwareAcceleration: this.options.hardwareAcceleration });
      }
      candidates.push(base);
    }

    try {
      let chosen: Record<string, unknown> | null = null;
      let lastSupport: unknown = null;
      for (const config of candidates) {
        if (typeof Ctor.isConfigSupported !== 'function') {
          chosen = config;
          break;
        }
        const support = await Ctor.isConfigSupported(config);
        lastSupport = support;
        if (support?.supported) {
          chosen = config;
          break;
        }
      }
      if (!chosen) {
        throw new FluxKitError('WEBCODECS_UNSUPPORTED', `WebCodecs cannot decode ${codecs[0]}`, lastSupport);
      }
      this.hardware = chosen.hardwareAcceleration === 'prefer-hardware' ? 'preferred' : 'software';

      this.videoDecoder = new Ctor({
        output: (frame: any) => this.onFrame(frame),
        error: (err: any) => {
          const message = `video decoder: ${err?.message ?? err}`;
          this.options.onError?.(new Error(message));
        },
      });
      this.videoDecoder.configure(chosen);
    } catch (err) {
      if (err instanceof FluxKitError) throw err;
      throw new FluxKitError(
        'WEBCODECS_CONFIG_FAILED',
        `failed to configure VideoDecoder for ${codecs[0]}`,
        err,
      );
    }
  }

  write(track: Track, samples: Sample[]): void {
    if (this.destroyed || samples.length === 0) return;
    if (track.kind === 'video') this.writeVideo(track, samples);
    else this.audio.write(samples);
  }

  private writeVideo(track: VideoTrack, samples: Sample[]): void {
    for (const sample of samples) this.videoBacklog.push({ track, sample });
    this.pumpVideo();
  }

  /**
   * Feed the decoder only a few frames ahead of the presentation clock.
   * Without this a fast VOD downloads minutes of frames into the queue and
   * either explodes memory or drops half a GOP (which breaks references).
   */
  private pumpVideo(): void {
    const Decoder = this.videoDecoder;
    const Chunk = g.EncodedVideoChunk;
    if (!Decoder || !Chunk || this.destroyed) return;

    while (this.videoBacklog.length > 0) {
      if (this.frames.length + Decoder.decodeQueueSize >= 8) break;
      const { track, sample } = this.videoBacklog.shift()!;
      const chunk = new Chunk({
        type: sample.keyframe ? 'key' : 'delta',
        timestamp: Math.round((sample.pts * 1e6) / track.timescale),
        duration: Math.round((sample.duration * 1e6) / track.timescale),
        data: sample.data,
      });
      try {
        Decoder.decode(chunk);
      } catch (err) {
        this.options.onError?.(err instanceof Error ? err : new Error(String(err)));
        return;
      }
    }
  }

  /** Seconds of compressed video queued ahead of the playhead. */
  get backlogSeconds(): number {
    if (this.videoBacklog.length === 0) return 0;
    const first = this.videoBacklog[0];
    return Math.max(0, first.sample.pts / first.track.timescale - this.currentTime);
  }

  private onFrame(frame: any): void {
    this.decodedVideo++;
    this.frames.push(frame);
    while (this.frames.length > 16) {
      const stale = this.frames.shift();
      stale?.close();
      this.droppedVideo++;
    }

    if (!this.anchored) {
      this.anchored = true;
      this.anchorWall = performance.now();
      this.anchorMedia = frame.timestamp / 1e6;
    }
    this.startRaf();
    this.pumpVideo();
  }

  private mediaTime(): number {
    const audioClock = this.audio.clock;
    if (audioClock !== null) return audioClock;
    return this.anchorMedia + ((performance.now() - this.anchorWall) / 1000) * this.rate;
  }

  private startRaf(): void {
    if (this.rafId !== 0 || this.paused || this.destroyed) return;
    this.rafId = requestAnimationFrame(this.tick);
  }

  private tick = (): void => {
    this.rafId = 0;
    if (this.paused || !this.anchored || this.destroyed) return;

    const now = this.mediaTime();
    let picked: any = null;
    while (this.frames.length > 0 && this.frames[0].timestamp / 1e6 <= now + 0.002) {
      if (picked) {
        picked.close();
        this.droppedVideo++;
      }
      picked = this.frames.shift();
    }
    if (picked) this.render(picked);

    this.pumpVideo();

    if (this.frames.length > 0) this.rafId = requestAnimationFrame(this.tick);
  };

  private render(frame: any): void {
    const ctx = this.ctx;
    if (!ctx) {
      frame.close();
      return;
    }
    const width = frame.displayWidth;
    const height = frame.displayHeight;
    if (!this.firstFrameReported && width > 0 && height > 0) {
      this.firstFrameReported = true;
      this.options.onFirstFrame?.(width, height);
    }
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }

    const cw = this.canvas.width;
    const ch = this.canvas.height;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, cw, ch);

    let dw = cw;
    let dh = ch;
    if (this.options.fit === 'contain') {
      const ratio = Math.min(cw / width, ch / height);
      dw = width * ratio;
      dh = height * ratio;
    } else if (this.options.fit === 'cover') {
      const ratio = Math.max(cw / width, ch / height);
      dw = width * ratio;
      dh = height * ratio;
    }
    ctx.drawImage(frame, (cw - dw) / 2, (ch - dh) / 2, dw, dh);
    frame.close();
  }

  setPaused(paused: boolean): void {
    if (paused === this.paused) return;
    this.paused = paused;
    this.audio.setPaused(paused);
    if (!paused) {
      this.anchored = false;
      const first = this.frames[0];
      if (first) {
        this.anchored = true;
        this.anchorWall = performance.now();
        this.anchorMedia = first.timestamp / 1e6;
      }
      this.startRaf();
    }
  }

  resumeAudio(): Promise<void> | void {
    return this.audio.resume();
  }

  setVolume(volume: number): void {
    this.audio.setVolume(volume);
  }

  setPlaybackRate(rate: number): void {
    if (!Number.isFinite(rate) || rate <= 0) return;
    const now = this.anchored ? this.mediaTime() : 0;
    this.rate = Math.min(4, Math.max(0.25, rate));
    this.audio.setRate(this.rate);
    if (this.anchored) {
      this.anchorMedia = now;
      this.anchorWall = performance.now();
    }
  }

  flush(): void {
    // Presentation is driven by the RAF clock; nothing to flush.
  }

  endOfStream(): void {
    // Nothing to signal: the frame queue drains on its own.
  }

  reset(): void {
    try {
      this.videoDecoder?.reset();
    } catch {
      // ignore
    }
    this.audio.reset();
    for (const frame of this.frames) frame.close();
    this.frames = [];
    this.videoBacklog = [];
    this.anchored = false;
    this.firstFrameReported = false;
  }

  destroy(): void {
    this.destroyed = true;
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.rafId = 0;
    for (const frame of this.frames) {
      try {
        frame.close();
      } catch {
        // ignore
      }
    }
    this.frames = [];
    this.videoBacklog = [];
    try {
      this.videoDecoder?.close();
    } catch {
      // ignore
    }
    this.videoDecoder = null;
    this.audio.destroy();
  }
}
