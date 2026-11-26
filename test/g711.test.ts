import { describe, expect, it } from 'vitest';
import { decodeG711, decodeG711Float } from '../src/codec/g711';

describe('G.711', () => {
  it('decodes A-law positive/negative zero', () => {
    const pcm = decodeG711(Uint8Array.of(0xd5, 0x55), 'alaw');
    expect(pcm[0]).toBe(8);
    expect(pcm[1]).toBe(-8);
  });

  it('decodes A-law near full scale', () => {
    const pcm = decodeG711(Uint8Array.of(0xaa, 0x2a), 'alaw');
    expect(pcm[0]).toBe(32256);
    expect(pcm[1]).toBe(-32256);
  });

  it('decodes mu-law silence and full scale', () => {
    const pcm = decodeG711(Uint8Array.of(0xff, 0x7f, 0x00), 'ulaw');
    expect(pcm[0]).toBe(0);
    expect(pcm[1]).toBe(0);
    expect(pcm[2]).toBe(-32124);
  });

  it('returns normalized floats', () => {
    const f = decodeG711Float(Uint8Array.of(0xff), 'ulaw');
    expect(f[0]).toBe(0);
    const max = decodeG711Float(Uint8Array.of(0xaa), 'alaw');
    expect(max[0]).toBeCloseTo(32256 / 32768, 5);
  });
});
