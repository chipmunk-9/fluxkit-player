import { describe, expect, it } from 'vitest';
import { buildInitSegment, Fmp4Muxer, mimeTypeFor } from '../src/remux/fmp4';
import { buildAvcC, parseAvcSps } from '../src/codec/h264';
import { buildAudioSpecificConfig } from '../src/codec/aac';
import type { AudioTrack, Sample, VideoTrack } from '../src/types';

interface Box {
  type: string;
  start: number;
  size: number;
  payload: Uint8Array;
}

function boxes(data: Uint8Array): Box[] {
  const out: Box[] = [];
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let offset = 0;
  while (offset + 8 <= data.length) {
    const size = view.getUint32(offset);
    const type = String.fromCharCode(data[offset + 4], data[offset + 5], data[offset + 6], data[offset + 7]);
    if (size < 8 || offset + size > data.length) break;
    out.push({ type, start: offset, size, payload: data.subarray(offset + 8, offset + size) });
    offset += size;
  }
  return out;
}

function b64(input: string): Uint8Array {
  return new Uint8Array(Buffer.from(input, 'base64'));
}

function makeVideoTrack(): VideoTrack {
  const sps = b64('Z2QAH6zZQFAFuhAAAAMAEAAAAwPI8UKg');
  const info = parseAvcSps(sps);
  return {
    kind: 'video',
    id: 1,
    codec: 'avc',
    timescale: 1000,
    width: info.width,
    height: info.height,
    codecPrivate: buildAvcC([sps], [b64('aM48gA==')], info),
    profile: info.profile,
    level: info.level,
  };
}

function sample(trackId: number, dts: number, keyframe: boolean, data: Uint8Array): Sample {
  return {
    trackId,
    kind: trackId === 1 ? 'video' : 'audio',
    dts,
    pts: dts,
    duration: 40,
    keyframe,
    data,
  };
}

describe('fMP4 muxer', () => {
  it('builds ftyp + moov with a single avc1 track', () => {
    const track = makeVideoTrack();
    const init = buildInitSegment(track);
    const top = boxes(init);
    expect(top.map((b) => b.type)).toEqual(['ftyp', 'moov']);

    const moov = top[1];
    const moovChildren = boxes(moov.payload);
    expect(moovChildren.map((b) => b.type).sort()).toEqual(['mvex', 'mvhd', 'trak'].sort());

    const trak = moovChildren.find((b) => b.type === 'trak')!;
    const mdia = boxes(trak.payload).find((b) => b.type === 'mdia')!;
    const minf = boxes(mdia.payload).find((b) => b.type === 'minf')!;
    const stbl = boxes(minf.payload).find((b) => b.type === 'stbl')!;
    const stsd = boxes(stbl.payload).find((b) => b.type === 'stsd')!;
    // stsd: version/flags(4) + entry_count(4) then the sample entry
    const entry = boxes(stsd.payload.subarray(8))[0];
    expect(entry.type).toBe('avc1');

    const avcC = boxes(entry.payload.subarray(78)).find((b) => b.type === 'avcC');
    expect(avcC).toBeDefined();
    expect(avcC!.payload[0]).toBe(1);

    const mvex = moovChildren.find((b) => b.type === 'mvex')!;
    const trex = boxes(mvex.payload)[0];
    expect(trex.type).toBe('trex');
    expect(new DataView(trex.payload.buffer, trex.payload.byteOffset).getUint32(4)).toBe(1);
  });

  it('builds an audio init segment with esds', () => {
    const track: AudioTrack = {
      kind: 'audio',
      id: 2,
      codec: 'aac',
      timescale: 1000,
      sampleRate: 44100,
      channels: 2,
      codecPrivate: buildAudioSpecificConfig(2, 44100, 2),
    };
    const init = buildInitSegment(track);
    const moov = boxes(init).find((b) => b.type === 'moov')!;
    const text = Buffer.from(moov.payload).toString('latin1');
    expect(text).toContain('mp4a');
    expect(text).toContain('esds');
  });

  it('builds an MP3 audio init segment with the MPEG audio object type', () => {
    const track: AudioTrack = {
      kind: 'audio',
      id: 2,
      codec: 'mp3',
      timescale: 1000,
      sampleRate: 44100,
      channels: 2,
    };
    expect(mimeTypeFor(track)).toBe('audio/mp4; codecs="mp4a.6B"');
    const init = buildInitSegment(track);
    const moov = boxes(init).find((b) => b.type === 'moov')!;
    const text = Buffer.from(moov.payload).toString('latin1');
    expect(text).toContain('mp4a');
    expect(text).toContain('esds');
    expect(text).toContain('\x6b');
  });

  it('writes moof + mdat with a correct data offset', () => {
    const track = makeVideoTrack();
    const muxer = new Fmp4Muxer(track);
    const a = new Uint8Array([0, 0, 0, 4, 0x65, 0x88, 0x84, 0x00]);
    const b = new Uint8Array([0, 0, 0, 3, 0x41, 0x9a, 0x02]);
    const fragment = muxer.fragment([sample(1, 0, true, a), sample(1, 40, false, b)]);

    const top = boxes(fragment);
    expect(top.map((x) => x.type)).toEqual(['moof', 'mdat']);

    const traf = boxes(top[0].payload).find((x) => x.type === 'traf')!;
    const trun = boxes(traf.payload).find((x) => x.type === 'trun')!;
    const view = new DataView(trun.payload.buffer, trun.payload.byteOffset);
    const sampleCount = view.getUint32(4);
    const dataOffset = view.getInt32(8);
    expect(sampleCount).toBe(2);
    expect(dataOffset).toBe(top[0].size + 8);

    expect(top[1].payload).toEqual(new Uint8Array([...a, ...b]));

    // Second fragment must increment the sequence number.
    const second = muxer.fragment([sample(1, 80, false, b)]);
    const mfhd = boxes(boxes(second)[0].payload)[0];
    expect(new DataView(mfhd.payload.buffer, mfhd.payload.byteOffset).getUint32(4)).toBe(2);
  });

  it('encodes composition offsets for B-frames', () => {
    const track = makeVideoTrack();
    const muxer = new Fmp4Muxer(track);
    const data = new Uint8Array([0, 0, 0, 2, 0x41, 0x01]);
    const withCts = { ...sample(1, 80, false, data), pts: 120 };
    const fragment = muxer.fragment([withCts]);
    const moof = boxes(fragment)[0];
    const traf = boxes(moof.payload).find((x) => x.type === 'traf')!;
    const trun = boxes(traf.payload).find((x) => x.type === 'trun')!;
    const view = new DataView(trun.payload.buffer, trun.payload.byteOffset);
    const cts = view.getInt32(24);
    expect(cts).toBe(40);
  });
});
