import { describe, expect, it } from 'vitest';
import {
  buildAudioSpecificConfig,
  parseAdts,
  parseAudioSpecificConfig,
} from '../src/codec/aac';
import { avcCodecString, buildAvcC, nalsToAvcc, parseAvcSps, splitAnnexB } from '../src/codec/h264';
import { buildHvcC, hevcCodecString, parseHevcSps } from '../src/codec/h265';

function b64(input: string): Uint8Array {
  return new Uint8Array(Buffer.from(input, 'base64'));
}

const AVC_SPS = 'Z2QAH6zZQFAFuhAAAAMAEAAAAwPI8UKg';
const HEVC_VPS = 'QAEMAf//AWAAAAMAkAAAAwAAAwBdlZgJ';
const HEVC_SPS = 'QgEBAWAAAAMAkAAAAwAAAwBdoAKAgC0WWVmkkyvAQEAAAAMAQAAAB4I=';
const HEVC_PPS = 'RAHBcrRiQA==';

describe('AAC helpers', () => {
  it('round-trips AudioSpecificConfig', () => {
    const asc = buildAudioSpecificConfig(2, 44100, 2);
    expect(Array.from(asc)).toEqual([0x12, 0x10]);
    const parsed = parseAudioSpecificConfig(asc);
    expect(parsed).toEqual({ objectType: 2, sampleRate: 44100, channels: 2 });
  });

  it('parses an ADTS header', () => {
    const frameLength = 10;
    const frame = new Uint8Array(frameLength);
    frame[0] = 0xff;
    frame[1] = 0xf1; // MPEG-4, no CRC
    frame[2] = 0x50; // profile 1 (AAC-LC), 44100 Hz, channel config 2
    frame[3] = 0x80 | ((frameLength >> 11) & 0x03);
    frame[4] = (frameLength >> 3) & 0xff;
    frame[5] = ((frameLength & 0x07) << 5) | 0x1f;
    frame[6] = 0xfc;

    const header = parseAdts(frame);
    expect(header).not.toBeNull();
    expect(header!.objectType).toBe(2);
    expect(header!.sampleRate).toBe(44100);
    expect(header!.channels).toBe(2);
    expect(header!.frameLength).toBe(frameLength);
    expect(header!.headerLength).toBe(7);
  });
});

describe('H.264 helpers', () => {
  it('splits Annex-B and rebuilds AVCC', () => {
    const au = Uint8Array.of(0, 0, 0, 1, 0x65, 1, 2, 3, 0, 0, 1, 0x41, 9);
    const nals = splitAnnexB(au);
    expect(nals).toHaveLength(2);
    expect(nals[0][0]).toBe(0x65);
    const avcc = nalsToAvcc(nals);
    expect([...avcc.subarray(0, 4)]).toEqual([0, 0, 0, 4]);
    expect(avcc.length).toBe(4 + 4 + 4 + 2);
  });

  it('builds an avcC and a codec string', () => {
    const sps = b64(AVC_SPS);
    const info = parseAvcSps(sps);
    const avcC = buildAvcC([sps], [b64('aM48gA==')], info);
    expect(avcC[0]).toBe(1);
    expect(avcCodecString(avcC)).toMatch(/^avc1\.[0-9A-F]{6}$/);
  });
});

describe('H.265 helpers', () => {
  it('builds hvcC and a correct codec string', () => {
    const info = parseHevcSps(b64(HEVC_SPS));
    const hvcC = buildHvcC(info, b64(HEVC_VPS), b64(HEVC_SPS), b64(HEVC_PPS));
    expect(hevcCodecString(hvcC)).toMatch(/^hvc1\.1\.[0-9A-F]+\.L\d+/);
  });
});
