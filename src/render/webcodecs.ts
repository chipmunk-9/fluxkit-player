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
import { hevcCodecString } from '../codec/h265';
import { aacCodecString } from '../codec/aac';

/* eslint-disable @typescript-eslint/no-explicit-any */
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
  private audioDecoder: any = null;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D | null = null;

  private frames: any[] = [];
  private videoBacklog: Array<{ track: VideoTrack; sample: Sample }> = [];
  private droppingGop = false;
  private rafId = 0;
  private paused = false;
  private anchored = false;
  private usingAudioClock = false;
  private anchorWall = 0;
  private anchorMedia = 0;
  private anchorCtx = 0;

  private audioCtx: AudioContext | null = null;
  private gain: GainNode | null = null;

  private decodedVideo = 0;
  private droppedVideo = 0;
  private decodedAudio = 0;
  private hardware: 'preferred' | 'software' | 'unknown' = 'unknown';
  private firstFrameReported = false;
  private destroyed = false;
  private volume: number;

  constructor(private readonly options: WebCodecsOptions, canvas?: HTMLCanvasElement) {
    this.canvas = canvas ?? document.createElement('canvas');
    this.canvas.style.width = '100%';
    this.canvas.style.height = '100%';
    this.canvas.style.display = 'block';
    this.volume = options.volume;
    this.ctx = this.canvas.getContext('2d', { alpha: false, desynchronized: true });
  }

  get stats(): RendererStats {
    return {
      decodedVideoFrames: this.decodedVideo,
      droppedVideoFrames: this.droppedVideo,
      decodedAudioFrames: this.decodedAudio,
    };
  }

  /** Presentation time in seconds (0 until the first frame is anchored). */
  get currentTime(): number {
    return this.anchored ? this.mediaTime() : 0;
  }

  get framesPending(): number {
    return this.frames.length;
  }

  get acceleration(): 'preferred' | 'software' | 'unknown' {
    return this.hardware;
  }

  get element(): HTMLCanvasElement {
    return this.canvas;
  }

  async attach(tracks: Track[]): Promise<void> {
    const video = tracks.find((t): t is VideoTrack => t.kind === 'video');
    if (video && !this.videoDecoder) await this.configureVideo(video);
    const audio = tracks.find((t): t is AudioTrack => t.kind === 'audio');
    if (audio && !this.audioDecoder) this.configureAudio(audio);
  }

  private async configureVideo(track: VideoTrack): Promise<void> {
    const Ctor = g.VideoDecoder;
    if (!Ctor) throw new FluxKitError('WEBCODECS_UNAVAILABLE', 'WebCodecs VideoDecoder is not available');

    const codec = track.codec === 'hevc' ? hevcCodecString(track.codecPrivate) : avcCodecString(track.codecPrivate);
    const base: Record<string, unknown> = {
      codec,
      description: track.codecPrivate,
      optimizeForLatency: true,
    };

    // Chrome reports 'prefer-hardware' as unsupported when the machine has no
    // hardware decoder, even though a software decoder exists. Try the
    // preference first, then fall back to letting the UA decide.
    const candidates: Record<string, unknown>[] = [];
    if (this.options.hardwareAcceleration !== 'no-preference') {
      candidates.push({ ...base, hardwareAcceleration: this.options.hardwareAcceleration });
    }
    candidates.push(base);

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
        throw new FluxKitError('WEBCODECS_UNSUPPORTED', `WebCodecs cannot decode ${codec}`, lastSupport);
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
      throw new FluxKitError('WEBCODECS_CONFIG_FAILED', `failed to configure VideoDecoder for ${codec}`, err);
    }
  }

  private configureAudio(track: AudioTrack): void {
    const Ctor = g.AudioDecoder;
    const Chunk = g.EncodedAudioChunk;
    if (!Ctor || !Chunk || !track.codecPrivate) return;
    const codec = aacCodecString(track.codecPrivate);
    try {
      this.audioDecoder = new Ctor({
        output: (data: any) => this.onAudio(data),
        error: (err: any) => {
          const message = `audio decoder: ${err?.message ?? err}`;
          this.options.onError?.(new Error(message));
        },
      });
      this.audioDecoder.configure({
        codec,
        sampleRate: track.sampleRate,
        numberOfChannels: track.channels,
        description: track.codecPrivate,
      });
    } catch (err) {
      // Audio is best-effort: video should still play.
      this.audioDecoder = null;
      this.options.onError?.(new FluxKitError('WEBCODECS_AUDIO_FAILED', 'AAC decoding is unavailable', err));
    }
  }

  write(track: Track, samples: Sample[]): void {
    if (this.destroyed || samples.length === 0) return;
    if (track.kind === 'video') this.writeVideo(track, samples);
    else this.writeAudio(track, samples);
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

      if (this.droppingGop) {
        if (!sample.keyframe) {
          this.droppedVideo++;
          continue;
        }
        this.droppingGop = false;
      }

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

  private writeAudio(track: AudioTrack, samples: Sample[]): void {
    const Decoder = this.audioDecoder;
    const Chunk = g.EncodedAudioChunk;
    if (!Decoder || !Chunk) return;
    for (const sample of samples) {
      if (Decoder.decodeQueueSize > 60) return;
      const chunk = new Chunk({
        type: 'key',
        timestamp: Math.round((sample.pts * 1e6) / track.timescale),
        duration: Math.round((sample.duration * 1e6) / track.timescale),
        data: sample.data,
      });
      try {
        Decoder.decode(chunk);
      } catch {
        return;
      }
    }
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
    if (this.usingAudioClock && this.audioCtx) {
      return this.anchorMedia + (this.audioCtx.currentTime - this.anchorCtx);
    }
    return this.anchorMedia + (performance.now() - this.anchorWall) / 1000;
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

  private ensureAudioContext(): AudioContext | null {
    if (this.audioCtx) return this.audioCtx;
    const Ctor = g.AudioContext || g.webkitAudioContext;
    if (!Ctor) return null;
    this.audioCtx = new Ctor();
    this.gain = this.audioCtx!.createGain();
    this.gain.gain.value = this.volume;
    this.gain.connect(this.audioCtx!.destination);
    return this.audioCtx;
  }

  private onAudio(data: any): void {
    this.decodedAudio++;
    const ctx = this.ensureAudioContext();
    if (!ctx || !this.gain || ctx.state !== 'running') {
      data.close();
      return;
    }

    try {
      const channels = data.numberOfChannels as number;
      const frames = data.numberOfFrames as number;
      const buffer = ctx.createBuffer(channels, frames, data.sampleRate);
      for (let ch = 0; ch < channels; ch++) {
        const plane = new Float32Array(frames);
        try {
          data.copyTo(plane, { planeIndex: ch, format: 'f32-planar' });
        } catch {
          data.copyTo(plane, { planeIndex: ch });
        }
        buffer.copyToChannel(plane, ch);
      }

      const pts = data.timestamp / 1e6;
      const now = ctx.currentTime;

      if (!this.usingAudioClock) {
        this.usingAudioClock = true;
        this.anchorMedia = pts;
        this.anchorCtx = now + 0.06;
        this.anchorWall = performance.now();
      }

      let startAt = this.anchorCtx + (pts - this.anchorMedia);
      if (startAt < now + 0.01) {
        startAt = now + 0.04;
        this.anchorCtx = startAt;
        this.anchorMedia = pts;
      }
      if (startAt > now + 1.5) {
        data.close();
        return;
      }

      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(this.gain);
      source.onended = () => {
        try {
          source.disconnect();
        } catch {
          // ignore
        }
      };
      source.start(startAt);
    } finally {
      try {
        data.close();
      } catch {
        // ignore
      }
    }
  }

  setPaused(paused: boolean): void {
    if (paused === this.paused) return;
    this.paused = paused;
    if (this.audioCtx) {
      if (paused) void this.audioCtx.suspend();
      else void this.audioCtx.resume();
    }
    if (!paused) {
      this.anchored = false;
      this.usingAudioClock = false;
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
    const ctx = this.ensureAudioContext();
    return ctx?.resume();
  }

  setVolume(volume: number): void {
    this.volume = volume;
    if (this.gain) this.gain.gain.value = volume;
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
      this.audioDecoder?.reset();
    } catch {
      // ignore
    }
    for (const frame of this.frames) frame.close();
    this.frames = [];
    this.videoBacklog = [];
    this.droppingGop = false;
    this.anchored = false;
    this.usingAudioClock = false;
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
      this.audioDecoder?.close();
    } catch {
      // ignore
    }
    this.videoDecoder = null;
    this.audioDecoder = null;
    if (this.audioCtx) {
      void this.audioCtx.close();
      this.audioCtx = null;
    }
    this.gain = null;
  }
}
