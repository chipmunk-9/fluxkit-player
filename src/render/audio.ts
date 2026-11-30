/**
 * Shared audio output.
 *
 * AAC goes through WebCodecs `AudioDecoder`; G.711 (A-law/μ-law) is decoded in
 * JS because MSE cannot mux it and browser support for the WebCodecs G.711
 * codecs is inconsistent. Both paths are scheduled through Web Audio.
 *
 * Two clock modes:
 *  - internal (default): audio is the master clock (used by WebCodecs/soft video)
 *  - external: schedule against another clock (the MSE <video>), so a G.711
 *    audio side channel stays in sync with an MSE video track
 */
import type { AudioTrack, Sample } from '../types';
import { aacCodecString } from '../codec/aac';
import { decodeG711Float, type G711Law } from '../codec/g711';

const g = globalThis as any;

export interface AudioOutputOptions {
  volume: number;
  onError?: (err: Error) => void;
}

export class AudioOutput {
  private decoder: any = null;
  private track: AudioTrack | null = null;
  private manualLaw: G711Law | null = null;
  private ctx: AudioContext | null = null;
  private gain: GainNode | null = null;
  private destination: MediaStreamAudioDestinationNode | null = null;
  private anchorMedia = 0;
  private anchorCtx = 0;
  private anchored = false;
  private volume: number;
  private destroyed = false;
  private clockSource: (() => number | null) | null = null;
  private rate = 1;

  decodedFrames = 0;

  private peakValue = 0;
  private peakAt = 0;

  constructor(private readonly options: AudioOutputOptions) {
    this.volume = options.volume;
  }

  get configured(): boolean {
    return this.decoder !== null || this.manualLaw !== null;
  }

  /** Peak absolute sample over the last second, 0..1. */
  get peak(): number {
    if (this.peakValue === 0) return 0;
    // Hold the last peak for a few seconds: VOD audio can be decoded in a
    // burst and then be quiet while the video keeps playing.
    return performance.now() - this.peakAt > 3000 ? 0 : this.peakValue;
  }

  get state(): string {
    return this.ctx?.state ?? 'none';
  }

  get volumeLevel(): number {
    return this.gain?.gain.value ?? this.volume;
  }

  /** Audio-only MediaStream for MediaRecorder (post-gain). */
  captureStream(): MediaStream | null {
    const ctx = this.ensureAudioContext();
    if (!ctx || !this.gain) return null;
    if (!this.destination) {
      this.destination = ctx.createMediaStreamDestination();
      this.gain.connect(this.destination);
    }
    return this.destination.stream;
  }

  configure(track: AudioTrack): void {
    this.track = track;

    if (track.codec === 'g711a' || track.codec === 'g711u') {
      // Decode in JS: 8 kHz mono G.711 is negligible CPU and avoids relying on
      // per-browser WebCodecs G.711 support.
      this.manualLaw = track.codec === 'g711a' ? 'alaw' : 'ulaw';
      this.decoder = null;
      return;
    }

    const Ctor = g.AudioDecoder;
    if (!Ctor || (track.codec === 'aac' && !track.codecPrivate)) return;
    try {
      this.decoder = new Ctor({
        output: (data: any) => this.onData(data),
        error: (err: any) => {
          this.options.onError?.(new Error(`audio decoder: ${err?.message ?? err}`));
        },
      });
      const config: Record<string, unknown> = {
        codec: track.codec === 'mp3' ? 'mp3' : aacCodecString(track.codecPrivate),
        sampleRate: track.sampleRate,
        numberOfChannels: track.channels,
      };
      if (track.codec === 'aac' && track.codecPrivate) config.description = track.codecPrivate;
      this.decoder.configure(config);
    } catch (err) {
      this.decoder = null;
      this.options.onError?.(err instanceof Error ? err : new Error(String(err)));
    }
  }

  write(samples: Sample[]): void {
    if (this.destroyed || samples.length === 0) return;
    if (this.manualLaw) {
      this.writeManual(samples, this.manualLaw);
      return;
    }

    const Decoder = this.decoder;
    const Chunk = g.EncodedAudioChunk;
    const track = this.track;
    if (!Decoder || !Chunk || !track) return;
    for (const sample of samples) {
      if (Decoder.decodeQueueSize > 60) return;
      try {
        Decoder.decode(
          new Chunk({
            type: 'key',
            timestamp: Math.round((sample.pts * 1e6) / track.timescale),
            duration: Math.round((sample.duration * 1e6) / track.timescale),
            data: sample.data,
          }),
        );
      } catch {
        return;
      }
    }
  }

  private writeManual(samples: Sample[], law: G711Law): void {
    const track = this.track;
    if (!track) return;
    this.ensureAudioContext();
    for (const sample of samples) {
      if (sample.data.length === 0) continue;
      const plane = decodeG711Float(sample.data, law);
      // Measure even while suspended: this makes "source is silent" visible.
      this.updatePeak([plane]);
      this.schedule([plane], track.sampleRate, sample.pts / track.timescale);
      this.decodedFrames++;
    }
  }

  private updatePeak(planes: Float32Array[]): void {
    let instant = 0;
    for (const plane of planes) {
      // Full scan: a stride can alias with pure tones (e.g. 1 kHz @ 8 kHz).
      for (let i = 0; i < plane.length; i++) {
        const value = Math.abs(plane[i]);
        if (value > instant) instant = value;
      }
    }
    const now = performance.now();
    if (now - this.peakAt > 1000) {
      this.peakValue = instant;
      this.peakAt = now;
    } else if (instant > this.peakValue) {
      this.peakValue = instant;
    }
  }

  /** Media time in seconds from the active clock, or null before playback. */
  get clock(): number | null {
    if (this.clockSource) return this.clockSource();
    if (!this.anchored || !this.ctx) return null;
    return this.anchorMedia + (this.ctx.currentTime - this.anchorCtx) * this.rate;
  }

  setClockSource(source: (() => number | null) | null): void {
    this.clockSource = source;
  }

  /** Changes the presentation rate; already-scheduled buffers finish at 1x. */
  setRate(rate: number): void {
    if (!Number.isFinite(rate) || rate <= 0) return;
    const clock = this.clock;
    this.rate = Math.min(4, Math.max(0.25, rate));
    if (this.ctx && clock !== null) {
      this.anchored = true;
      this.anchorMedia = clock;
      this.anchorCtx = this.ctx.currentTime;
    }
  }

  private ensureAudioContext(): AudioContext | null {
    if (this.ctx) return this.ctx;
    const Ctor = g.AudioContext || g.webkitAudioContext;
    if (!Ctor) return null;
    this.ctx = new Ctor();
    this.gain = this.ctx!.createGain();
    this.gain.gain.value = this.volume;
    this.gain.connect(this.ctx!.destination);
    return this.ctx;
  }

  private onData(data: any): void {
    try {
      const channels = data.numberOfChannels as number;
      const frames = data.numberOfFrames as number;
      const planes: Float32Array[] = [];
      for (let ch = 0; ch < channels; ch++) {
        const plane = new Float32Array(frames);
        try {
          data.copyTo(plane, { planeIndex: ch, format: 'f32-planar' });
        } catch {
          data.copyTo(plane, { planeIndex: ch });
        }
        planes.push(plane);
      }
      this.updatePeak(planes);

      const ctx = this.ensureAudioContext();
      if (!ctx || !this.gain || ctx.state !== 'running') return;

      this.schedule(planes, data.sampleRate as number, data.timestamp / 1e6);
      this.decodedFrames++;
    } finally {
      try {
        data.close();
      } catch {
        // ignore
      }
    }
  }

  private schedule(planes: Float32Array[], sampleRate: number, pts: number): void {
    const ctx = this.ensureAudioContext();
    if (!ctx || !this.gain || ctx.state !== 'running') return;

    const now = ctx.currentTime;
    let startAt: number;

    const external = this.clockSource?.();
    if (external !== null && external !== undefined) {
      // Follow the video clock (MSE): schedule relative to how far this audio
      // chunk is from the current playhead.
      const delay = (pts - external) / this.rate;
      if (delay < -0.3) return;
      if (delay > 2) return;
      startAt = now + Math.max(0, delay) + 0.02;
    } else {
      if (!this.anchored) {
        this.anchored = true;
        this.anchorMedia = pts;
        this.anchorCtx = now + 0.06;
      }
      startAt = this.anchorCtx + (pts - this.anchorMedia) / this.rate;
      if (startAt < now + 0.01) {
        startAt = now + 0.04;
        this.anchorCtx = startAt;
        this.anchorMedia = pts;
      }
      if (startAt > now + 1.5) return;
    }

    const buffer = ctx.createBuffer(planes.length, planes[0].length, sampleRate);
    for (let ch = 0; ch < planes.length; ch++)
      buffer.copyToChannel(planes[ch] as Float32Array<ArrayBuffer>, ch);

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = this.rate;
    source.connect(this.gain);
    source.onended = () => {
      try {
        source.disconnect();
      } catch {
        // ignore
      }
    };
    source.start(startAt);
  }

  resume(): Promise<void> | void {
    return this.ensureAudioContext()?.resume();
  }

  setPaused(paused: boolean): void {
    if (!this.ctx) return;
    if (paused) void this.ctx.suspend();
    else void this.ctx.resume();
  }

  setVolume(volume: number): void {
    this.volume = volume;
    if (this.gain) this.gain.gain.value = volume;
  }

  reset(): void {
    try {
      this.decoder?.reset();
    } catch {
      // ignore
    }
    this.anchored = false;
  }

  destroy(): void {
    this.destroyed = true;
    try {
      this.decoder?.close();
    } catch {
      // ignore
    }
    this.decoder = null;
    this.manualLaw = null;
    if (this.ctx) {
      void this.ctx.close();
      this.ctx = null;
    }
    this.gain = null;
    this.destination = null;
  }
}
