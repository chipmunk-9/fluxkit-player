import { describe, expect, it } from 'vitest';
import { H264BsdDecoder } from '../src/soft/h264bsd';
import { Libde265Decoder } from '../src/soft/libde265';
import { buildAvcC, parseAvcSps } from '../src/codec/h264';
import { buildHvcC, parseHevcSps } from '../src/codec/h265';
import { FluxKitError } from '../src/types';

function b64(input: string): Uint8Array {
  return new Uint8Array(Buffer.from(input, 'base64'));
}

function contains(haystack: Uint8Array, needle: Uint8Array): boolean {
  outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return true;
  }
  return false;
}

const AVC_SPS = 'Z2QAH6zZQFAFuhAAAAMAEAAAAwPI8UKg';
const AVC_PPS = 'aM48gA==';
const HEVC_VPS = 'QAEMAf//AWAAAAMAkAAAAwAAAwBdlZgJ';
const HEVC_SPS = 'QgEBAWAAAAMAkAAAAwAAAwBdoAKAgC0WWVmkkyvAQEAAAAMAQAAAB4I=';
const HEVC_PPS = 'RAHBcrRiQA==';

function avcConfig(profile?: number): Uint8Array {
  const sps = b64(AVC_SPS);
  const config = buildAvcC([sps], [b64(AVC_PPS)], parseAvcSps(sps));
  if (profile !== undefined) config[1] = profile;
  return config;
}

describe('software decoders', () => {
  it('rejects High profile H.264 with a clear error', async () => {
    const decoder = new H264BsdDecoder();
    await expect(
      decoder.configure({
        kind: 'video',
        id: 1,
        codec: 'avc',
        timescale: 1000,
        width: 640,
        height: 360,
        codecPrivate: avcConfig(),
      }),
    ).rejects.toMatchObject({ code: 'SOFT_PROFILE_UNSUPPORTED' });
  });

  it('accepts Baseline and injects SPS/PPS before a keyframe', async () => {
    const decoder = new H264BsdDecoder();
    await decoder.configure({
      kind: 'video',
      id: 1,
      codec: 'avc',
      timescale: 1000,
      width: 640,
      height: 360,
      codecPrivate: avcConfig(66),
    });

    const calls: Uint8Array[] = [];
    await decoder.init(async () => ({
      default: async () => ({
        Decoder: class {
          decode(data: Uint8Array, picId: number) {
            calls.push(Uint8Array.from(data));
            return {
              picture: {
                picId,
                info: {
                  picWidth: 8,
                  picHeight: 8,
                  cropParams: { cropLeftOffset: 0, cropTopOffset: 0, cropOutWidth: 8, cropOutHeight: 8 },
                },
                bytes: new Uint8Array(8 * 8 + 2 * 4 * 4),
              },
              extraPictureCount: 0,
            };
          }
        },
      }),
    }));

    const au = Uint8Array.of(0, 0, 0, 1, 0x65, 1, 2, 3);
    const frames = decoder.decode(au, 40_000, true);
    expect(frames).toHaveLength(1);
    expect(frames[0].crop.width).toBe(8);
    expect(contains(calls[0], b64(AVC_SPS))).toBe(true);
    expect(contains(calls[0], b64(AVC_PPS))).toBe(true);
    expect(contains(calls[0], au)).toBe(true);
  });

  it('feeds libde265 parameter sets from hvcC on keyframes', async () => {
    const info = parseHevcSps(b64(HEVC_SPS));
    const hvcC = buildHvcC(info, b64(HEVC_VPS), b64(HEVC_SPS), b64(HEVC_PPS));

    const decoder = new Libde265Decoder();
    await decoder.configure({
      kind: 'video',
      id: 1,
      codec: 'hevc',
      timescale: 90000,
      width: 1280,
      height: 720,
      codecPrivate: hvcC,
    });

    const pushes: Array<{ nal: Uint8Array; pts: bigint }> = [];
    let endOfFrame = 0;
    await decoder.init(async () => ({
      default: async () => ({
        Error: { ERROR_WAITING_FOR_INPUT_DATA: 13 },
        isOk: (code: number) => code === 0,
        Decoder: class {
          pushNal(nal: Uint8Array, pts: bigint) {
            pushes.push({ nal: Uint8Array.from(nal), pts });
          }
          pushEndOfFrame() {
            endOfFrame++;
          }
          decode() {
            return { error: 13, more: false };
          }
          getNextPicture() {
            return null;
          }
          delete() {}
        },
      }),
    }));

    const au = Uint8Array.of(0, 0, 0, 1, 0x26, 0x01, 0xaf, 0x09, 0, 0, 0, 1, 0x02, 0x01, 0xd0);
    decoder.decode(au, 500_000, true);

    // VPS + SPS + PPS + 2 NAL units
    expect(pushes).toHaveLength(5);
    expect(pushes[0].nal).toEqual(b64(HEVC_VPS));
    expect(pushes[1].nal).toEqual(b64(HEVC_SPS));
    expect(pushes[2].nal).toEqual(b64(HEVC_PPS));
    expect(pushes[3].nal[0]).toBe(0x26);
    expect(pushes[3].pts).toBe(500_000n);
    expect(endOfFrame).toBe(1);
    decoder.close();
  });

  it('reports a missing module as SOFT_DECODER_MISSING', async () => {
    const { createSoftwareDecoder } = await import('../src/soft');

    await expect(
      createSoftwareDecoder(
        {
          kind: 'video',
          id: 1,
          codec: 'hevc',
          timescale: 90000,
          width: 1280,
          height: 720,
          codecPrivate: buildHvcC(parseHevcSps(b64(HEVC_SPS)), b64(HEVC_VPS), b64(HEVC_SPS), b64(HEVC_PPS)),
        },
        {
          hevc: async () => {
            throw new Error('module not installed');
          },
        },
      ),
    ).rejects.toBeInstanceOf(FluxKitError);
  });
});
