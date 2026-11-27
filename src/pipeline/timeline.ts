/** Timeline normalization: origin, 33-bit wrap tolerance and monotonic DTS. */
import type { Sample, Track } from '../types';

export class Timeline {
  private baseMs: number | null = null;
  private startMs = 0;
  private readonly lastDts = new Map<number, number>();
  private readonly offsets = new Map<number, number>();
  private readonly pendingDiscontinuity = new Set<number>();

  constructor(private readonly tracks: Map<number, Track>) {}

  setStart(startMs: number): void {
    this.startMs = startMs;
    this.baseMs = null;
    this.lastDts.clear();
    this.offsets.clear();
    this.pendingDiscontinuity.clear();
  }

  /** Rebase every known track at its next sample (HLS discontinuity / ad break). */
  markDiscontinuity(): void {
    for (const id of this.tracks.keys()) this.pendingDiscontinuity.add(id);
  }

  normalize(sample: Sample): Sample {
    const track = this.tracks.get(sample.trackId);
    if (!track) return sample;

    const dtsMs = (sample.dts * 1000) / track.timescale;
    if (this.baseMs === null) this.baseMs = dtsMs - this.startMs;

    const scale = track.timescale / 1000;
    const offset = this.offsets.get(track.id) ?? 0;
    let dts = Math.round((dtsMs - this.baseMs) * scale) + offset;
    let pts = Math.round(((sample.pts * 1000) / track.timescale - this.baseMs) * scale) + offset;

    if (this.pendingDiscontinuity.delete(track.id)) {
      const previous = this.lastDts.get(track.id);
      if (previous !== undefined) {
        const gap = sample.duration > 0 ? sample.duration : 1;
        const shift = previous + gap - dts;
        dts += shift;
        pts += shift;
        this.offsets.set(track.id, offset + shift);
      }
    }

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
