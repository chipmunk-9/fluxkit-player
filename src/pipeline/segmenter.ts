/** Groups samples into MSE-friendly fragments, cutting on video keyframes. */
import type { Sample, Track } from '../types';

export interface SegmenterOptions {
  durationMs: number;
  onSegment: (track: Track, samples: Sample[]) => void;
  getTrack: (id: number) => Track | undefined;
}

export class Segmenter {
  private readonly buffers = new Map<number, Sample[]>();
  private windowStart = Number.POSITIVE_INFINITY;

  constructor(private readonly options: SegmenterOptions) {}

  push(sample: Sample): void {
    const track = this.options.getTrack(sample.trackId);
    if (!track) return;

    const ms = (sample.dts * 1000) / track.timescale;
    if (!Number.isFinite(this.windowStart)) this.windowStart = ms;

    const isCutPoint =
      sample.kind === 'video' &&
      sample.keyframe &&
      this.hasSamples() &&
      ms - this.windowStart >= this.options.durationMs;

    if (isCutPoint) {
      this.flush();
      this.windowStart = ms;
    }

    let buffer = this.buffers.get(track.id);
    if (!buffer) {
      buffer = [];
      this.buffers.set(track.id, buffer);
    }
    buffer.push(sample);

    if (ms - this.windowStart >= this.options.durationMs * 2) this.flush();
  }

  private hasSamples(): boolean {
    for (const buffer of this.buffers.values()) if (buffer.length > 0) return true;
    return false;
  }

  flush(): void {
    for (const [trackId, samples] of this.buffers) {
      if (samples.length === 0) continue;
      const track = this.options.getTrack(trackId);
      if (!track) continue;

      for (let i = 0; i < samples.length - 1; i++) {
        const delta = samples[i + 1].dts - samples[i].dts;
        if (delta > 0) samples[i] = { ...samples[i], duration: delta };
      }
      this.options.onSegment(track, samples);
    }
    this.buffers.clear();
    this.windowStart = Number.POSITIVE_INFINITY;
  }
}
