/**
 * Shared AAC audio output: AudioDecoder → Web Audio with a jitter buffer.
 * Used by both the WebCodecs and the WASM software renderers.
 */
import type { AudioTrack, Sample } from '../types';
import { aacCodecString } from '../codec/aac';

/* eslint-disable @typescript-eslint/no-explicit-any */
const g = globalThis as any;

export interface AudioOutputOptions {
  volume: number;
  onError?: (err: Error) => void;
}

export class AudioOutput {
  private decoder: any = null;
  private track: AudioTrack | null = null;
  private ctx: AudioContext | null = null;
  private gain: GainNode | null = null;
  private anchorMedia = 0;
  private anchorCtx = 0;
  private anchored = false;
  private volume: number;
  private destroyed = false;

  decodedFrames = 0;

  constructor(private readonly options: AudioOutputOptions) {
    this.volume = options.volume;
  }

  get configured(): boolean {
    return this.decoder !== null;
  }

  configure(track: AudioTrack): void {
    const Ctor = g.AudioDecoder;
    if (!Ctor || !track.codecPrivate) return;
    try {
      this.decoder = new Ctor({
        output: (data: any) => this.onData(data),
        error: (err: any) => {
          this.options.onError?.(new Error(`audio decoder: ${err?.message ?? err}`));
        },
      });
      this.decoder.configure({
        codec: aacCodecString(track.codecPrivate),
        sampleRate: track.sampleRate,
        numberOfChannels: track.channels,
        description: track.codecPrivate,
      });
      this.track = track;
    } catch (err) {
      this.decoder = null;
      this.options.onError?.(err instanceof Error ? err : new Error(String(err)));
    }
  }

  write(samples: Sample[]): void {
    const Decoder = this.decoder;
    const Chunk = g.EncodedAudioChunk;
    const track = this.track;
    if (!Decoder || !Chunk || !track || this.destroyed) return;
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

  /** Media time in seconds from the audio clock, or null before the first buffer. */
  get clock(): number | null {
    if (!this.anchored || !this.ctx) return null;
    return this.anchorMedia + (this.ctx.currentTime - this.anchorCtx);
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
    this.decodedFrames++;
    const ctx = this.ensureAudioContext();
    if (!ctx || !this.gain || ctx.state !== 'running') {
      try {
        data.close();
      } catch {
        // ignore
      }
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

      if (!this.anchored) {
        this.anchored = true;
        this.anchorMedia = pts;
        this.anchorCtx = now + 0.06;
      }

      let startAt = this.anchorCtx + (pts - this.anchorMedia);
      if (startAt < now + 0.01) {
        startAt = now + 0.04;
        this.anchorCtx = startAt;
        this.anchorMedia = pts;
      }
      if (startAt > now + 1.5) return;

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
    if (this.ctx) {
      void this.ctx.close();
      this.ctx = null;
    }
    this.gain = null;
  }
}
