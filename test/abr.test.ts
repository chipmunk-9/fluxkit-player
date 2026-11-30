import { describe, expect, it } from 'vitest';
import { chooseAbrVariant, videoCodecFamily } from '../src/source/abr';
import type { HlsVariant } from '../src/demux/hls';

const variants: HlsVariant[] = [
  { uri: 'low.m3u8', bandwidth: 400_000 },
  { uri: 'mid.m3u8', bandwidth: 1_200_000 },
  { uri: 'high.m3u8', bandwidth: 3_000_000 },
];

const base = {
  variants,
  buffer: 6,
  throughput: 5_000_000,
  live: false,
  liveBufferTarget: 1.5,
  lowBuffer: 2,
  highBuffer: 8,
};

describe('videoCodecFamily', () => {
  it('groups AVC and HEVC codec strings', () => {
    expect(videoCodecFamily('avc1.640020,mp4a.40.2')).toBe('avc');
    expect(videoCodecFamily('avc3.4d401e')).toBe('avc');
    expect(videoCodecFamily('hvc1.1.6.L93.B0')).toBe('hevc');
    expect(videoCodecFamily('hev1.1.6.L93.B0')).toBe('hevc');
    expect(videoCodecFamily(undefined)).toBeNull();
  });
});

describe('chooseAbrVariant', () => {
  it('keeps the current variant in the hysteresis band', () => {
    expect(chooseAbrVariant({ ...base, currentUri: 'mid.m3u8' })).toBeNull();
  });

  it('steps down when the buffer is low', () => {
    expect(chooseAbrVariant({ ...base, currentUri: 'high.m3u8', buffer: 1, throughput: 2_000_000 })).toBe(
      variants[1],
    );
  });

  it('keeps the current variant when throughput is healthy despite a low buffer', () => {
    expect(
      chooseAbrVariant({ ...base, currentUri: 'high.m3u8', buffer: 1, throughput: 6_000_000 }),
    ).toBeNull();
  });

  it('does not step below the lowest variant', () => {
    expect(chooseAbrVariant({ ...base, currentUri: 'low.m3u8', buffer: 0 })).toBeNull();
  });

  it('steps up when the buffer is healthy and throughput is sufficient', () => {
    expect(chooseAbrVariant({ ...base, currentUri: 'mid.m3u8', buffer: 10, throughput: 4_000_000 })).toBe(
      variants[2],
    );
  });

  it('does not step up when throughput is below the next variant', () => {
    expect(
      chooseAbrVariant({ ...base, currentUri: 'mid.m3u8', buffer: 10, throughput: 1_000_000 }),
    ).toBeNull();
  });

  it('uses a lower high-buffer threshold for live streams', () => {
    expect(
      chooseAbrVariant({
        ...base,
        currentUri: 'mid.m3u8',
        buffer: 4.5,
        live: true,
      }),
    ).toBe(variants[2]);
  });

  it('returns null when the current URI is not in the ladder', () => {
    expect(chooseAbrVariant({ ...base, currentUri: 'other.m3u8', buffer: 0 })).toBeNull();
  });

  it('returns null for a single-variant ladder', () => {
    expect(chooseAbrVariant({ ...base, variants: [variants[0]], currentUri: 'low.m3u8' })).toBeNull();
  });
});
