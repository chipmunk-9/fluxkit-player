import { describe, expect, it } from 'vitest';
import { buildHvcC, hevcCodecCandidates, hevcCodecString, parseHevcSps } from '../src/codec/h265';
import { parseHvcC } from '../src/codec/config';
import { mimeTypeCandidatesFor } from '../src/remux/fmp4';
import type { VideoTrack } from '../src/types';

const VPS = 'QAEMAf//AWAAAAMAkAAAAwAAAwBdlZgJ';
const SPS = 'QgEBAWAAAAMAkAAAAwAAAwBdoAKAgC0WWVmkkyvAQEAAAAMAQAAAB4I=';
const PPS = 'RAHBcrRiQA==';

function b64(input: string): Uint8Array {
  return new Uint8Array(Buffer.from(input, 'base64'));
}

describe('HEVC', () => {
  it('parses a 1280x720 Main profile SPS', () => {
    const info = parseHevcSps(b64(SPS));
    expect(info.width).toBe(1280);
    expect(info.height).toBe(720);
    expect(info.profileIdc).toBe(1);
    expect(info.levelIdc).toBe(93);
    expect(info.chromaFormat).toBe(1);
    expect(info.bitDepthLuma).toBe(8);
  });

  it('builds an hvcC that round-trips', () => {
    const info = parseHevcSps(b64(SPS));
    const hvcC = buildHvcC(info, b64(VPS), b64(SPS), b64(PPS));
    expect(hvcC[0]).toBe(1);
    expect(hvcC[1]).toBe(0x01); // profile space 0, tier 0, profile 1
    expect(hvcC.length).toBeGreaterThan(23);

    const parsed = parseHvcC(hvcC);
    expect(parsed.sps).toHaveLength(1);
    expect(parsed.pps).toHaveLength(1);
    expect(parsed.vps).toHaveLength(1);
    expect(parsed.info?.width).toBe(1280);
  });

  it('produces a valid RFC 6381 codec string', () => {
    const hvcC = buildHvcC(parseHevcSps(b64(SPS)), b64(VPS), b64(SPS), b64(PPS));
    expect(hevcCodecString(hvcC)).toBe('hvc1.1.6.L93.90');
    const candidates = hevcCodecCandidates(hvcC);
    expect(candidates).toContain('hvc1.1.6.L93.B0');
    expect(candidates).toContain('hvc1.1.6.L93');
    expect(candidates).toContain('hev1.1.6.L93.B0');

    const track: VideoTrack = {
      kind: 'video',
      id: 1,
      codec: 'hevc',
      timescale: 90_000,
      width: 1280,
      height: 720,
      codecPrivate: hvcC,
    };
    expect(mimeTypeCandidatesFor(track)).toContain('video/mp4; codecs="hvc1.1.6.L93.B0"');
  });
});
