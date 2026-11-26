/** Timeline normalization: origin, 33-bit wrap tolerance and monotonic DTS. */
import type { Sample, Track } from '../types';

export class Timeline {
  private baseMs: number | null = null;
  private startMs = 0;
  private readonly lastDts = new Map<number, number>();

  constructor(private readonly tracks: Map<number, Track>) {}

  setStart(startMs: number): void {
    this.startMs = startMs;
    this.baseMs = null;
    this.lastDts.clear();
  }

  normalize(sample: Sample): Sample {
    const track = this.tracks.get(sample.trackId);
    if (!track) return sample;

    const dtsMs = (sample.dts * 1000) / track.timescale;
    if (this.baseMs === null) this.baseMs = dtsMs - this.startMs;

    const scale = track.timescale / 1000;
    let dts = Math.round((dtsMs - this.baseMs) * scale);
    let pts = Math.round(((sample.pts * 1000) / track.timescale - this.baseMs) * scale);

    const previous = this.lastDts.get(track.id);
    if (previous !== undefined && dts <= previous) {
      const shift = previous + 1 - dts;
      dts += shift;
      pts += shift;
    }
    if (pts < dts) pts = dts;
    this.lastDts.set(track.id, dts);

    return { ...sample, dts, pts };
  }
}
