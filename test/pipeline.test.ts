import { describe, expect, it } from 'vitest';
import { Timeline } from '../src/pipeline/timeline';
import { Segmenter } from '../src/pipeline/segmenter';
import type { Sample, Track } from '../src/types';

function track(id: number, kind: 'video' | 'audio', timescale: number): Track {
  if (kind === 'video') {
    return {
      kind: 'video',
      id,
      codec: 'avc',
      timescale,
      width: 640,
      height: 360,
      codecPrivate: new Uint8Array([1, 0x42, 0, 0x1e]),
    };
  }
  return { kind: 'audio', id, codec: 'aac', timescale, sampleRate: 48000, channels: 2 };
}

function sample(
  trackId: number,
  kind: 'video' | 'audio',
  dts: number,
  keyframe = false,
  duration = 0,
): Sample {
  return {
    trackId,
    kind,
    dts,
    pts: dts,
    duration,
    keyframe,
    data: Uint8Array.of(1, 2, 3),
  };
}

describe('Timeline', () => {
  it('normalizes the first sample to zero and maps other tracks onto it', () => {
    const tracks = new Map<number, Track>([
      [1, track(1, 'video', 90000)],
      [2, track(2, 'audio', 48000)],
    ]);
    const timeline = new Timeline(tracks);

    const v1 = timeline.normalize(sample(1, 'video', 90000));
    expect(v1.dts).toBe(0);

    const v2 = timeline.normalize(sample(1, 'video', 93000));
    expect(v2.dts).toBe(3000); // 1/30s at 90 kHz

    const a1 = timeline.normalize(sample(2, 'audio', 48000));
    expect(a1.dts).toBe(0);
  });

  it('preserves negative composition offsets', () => {
    const tracks = new Map<number, Track>([[1, track(1, 'video', 90000)]]);
    const timeline = new Timeline(tracks);
    const input = { ...sample(1, 'video', 90000, true, 3750), pts: 86250 };
    const first = timeline.normalize(input);
    expect(first.dts).toBe(0);
    expect(first.pts).toBe(-3750);
  });

  it('supports a non-zero start time', () => {
    const tracks = new Map<number, Track>([[1, track(1, 'video', 1000)]]);
    const timeline = new Timeline(tracks);
    timeline.setStart(5000);
    const first = timeline.normalize(sample(1, 'video', 12000));
    expect(first.dts).toBe(5000);
  });

  it('rebases forward timestamp jumps at a discontinuity', () => {
    const tracks = new Map<number, Track>([[1, track(1, 'video', 90000)]]);
    const timeline = new Timeline(tracks);
    timeline.normalize(sample(1, 'video', 90000, true, 3000));
    timeline.normalize(sample(1, 'video', 93000, false, 3000));

    timeline.markDiscontinuity();
    const after = timeline.normalize(sample(1, 'video', 90000, true, 3000));
    expect(after.dts).toBe(6000); // previous 3000 + one frame
    const next = timeline.normalize(sample(1, 'video', 93000, false, 3000));
    expect(next.dts).toBe(9000);
  });

  it('rebases backward timestamp jumps at a discontinuity', () => {
    const tracks = new Map<number, Track>([[1, track(1, 'video', 90000)]]);
    const timeline = new Timeline(tracks);
    timeline.normalize(sample(1, 'video', 120000, true, 3000));
    timeline.normalize(sample(1, 'video', 123000, false, 3000));

    timeline.markDiscontinuity();
    const after = timeline.normalize(sample(1, 'video', 90000, true, 3000));
    expect(after.dts).toBe(6000);
  });

  it('keeps the discontinuity offset for every later sample', () => {
    const tracks = new Map<number, Track>([[1, track(1, 'video', 1000)]]);
    const timeline = new Timeline(tracks);
    timeline.normalize(sample(1, 'video', 1000, true, 40));
    timeline.markDiscontinuity();
    const first = timeline.normalize(sample(1, 'video', 5000, true, 40));
    const second = timeline.normalize(sample(1, 'video', 5040, false, 40));
    expect(first.dts).toBe(40);
    expect(second.dts).toBe(80);
  });

  it('rebases each track independently', () => {
    const tracks = new Map<number, Track>([
      [1, track(1, 'video', 90000)],
      [2, track(2, 'audio', 48000)],
    ]);
    const timeline = new Timeline(tracks);
    timeline.normalize(sample(1, 'video', 90000, true, 3000));
    timeline.normalize(sample(1, 'video', 93000, false, 3000));
    timeline.normalize(sample(2, 'audio', 48000, true, 1024));
    timeline.normalize(sample(2, 'audio', 49024, true, 1024));

    timeline.markDiscontinuity();
    const video = timeline.normalize(sample(1, 'video', 90000, true, 3000));
    const audio = timeline.normalize(sample(2, 'audio', 48000, true, 1024));
    expect(video.dts).toBe(6000);
    expect(audio.dts).toBe(2048);
  });

  it('clears discontinuity offsets on setStart', () => {
    const tracks = new Map<number, Track>([[1, track(1, 'video', 1000)]]);
    const timeline = new Timeline(tracks);
    timeline.normalize(sample(1, 'video', 1000, true, 40));
    timeline.markDiscontinuity();
    timeline.normalize(sample(1, 'video', 5000, true, 40));

    timeline.setStart(0);
    const reset = timeline.normalize(sample(1, 'video', 93000, true, 40));
    expect(reset.dts).toBe(0);
  });

  it('forces monotonic DTS', () => {
    const tracks = new Map<number, Track>([[1, track(1, 'video', 1000)]]);
    const timeline = new Timeline(tracks);
    timeline.normalize(sample(1, 'video', 1000));
    const out = timeline.normalize(sample(1, 'video', 1000));
    expect(out.dts).toBe(1);
    const back = timeline.normalize(sample(1, 'video', 500));
    expect(back.dts).toBe(2);
  });
});

describe('Segmenter', () => {
  it('cuts on video keyframes and computes durations', () => {
    const tracks = new Map<number, Track>([
      [1, track(1, 'video', 1000)],
      [2, track(2, 'audio', 1000)],
    ]);
    const segments: Array<{ trackId: number; count: number; first: number }> = [];
    const segmenter = new Segmenter({
      durationMs: 500,
      getTrack: (id) => tracks.get(id),
      onSegment: (t, samples) =>
        segments.push({ trackId: t.id, count: samples.length, first: samples[0].dts }),
    });

    segmenter.push(sample(1, 'video', 0, true));
    segmenter.push(sample(1, 'video', 100));
    segmenter.push(sample(1, 'video', 200));
    segmenter.push(sample(2, 'audio', 0));
    segmenter.push(sample(2, 'audio', 100));
    segmenter.push(sample(1, 'video', 600, true)); // cut here

    expect(segments).toHaveLength(2);
    expect(segments.find((s) => s.trackId === 1)).toMatchObject({ count: 3, first: 0 });
    expect(segments.find((s) => s.trackId === 2)).toMatchObject({ count: 2, first: 0 });

    segmenter.push(sample(1, 'video', 700));
    segmenter.flush();
    expect(segments).toHaveLength(3);
    const videoSegments = segments.filter((s) => s.trackId === 1);
    expect(videoSegments[videoSegments.length - 1]).toMatchObject({ first: 600, count: 2 });
  });
});
