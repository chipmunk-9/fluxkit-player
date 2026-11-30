import { describe, expect, it } from 'vitest';
import { TsDemuxer } from '../src/demux/ts';
import type { Sample, Track } from '../src/types';

function packet(pid: number, payload: Uint8Array, pusi: boolean, continuity: number): Uint8Array {
  const out = new Uint8Array(188);
  out[0] = 0x47;
  out[1] = (pusi ? 0x40 : 0) | ((pid >> 8) & 0x1f);
  out[2] = pid & 0xff;
  if (payload.length < 184) {
    out[3] = 0x30 | (continuity & 0x0f);
    const adaptationLength = 183 - payload.length;
    out[4] = adaptationLength;
    if (adaptationLength > 0) out[5] = 0;
    out.fill(0xff, 6, 4 + 1 + adaptationLength);
    out.set(payload, 4 + 1 + adaptationLength);
  } else {
    out[3] = 0x10 | (continuity & 0x0f);
    out.set(payload.subarray(0, 184), 4);
  }
  return out;
}

function packetize(pid: number, data: Uint8Array, continuity = 0): Uint8Array[] {
  const packets: Uint8Array[] = [];
  let offset = 0;
  while (offset < data.length) {
    packets.push(packet(pid, data.subarray(offset, offset + 184), offset === 0, continuity++));
    offset += 184;
  }
  return packets;
}

function timestamp(value: number): Uint8Array {
  return Uint8Array.of(
    0x21 | (((value >> 30) & 0x7) << 1),
    (value >> 22) & 0xff,
    0x01 | (((value >> 15) & 0x7f) << 1),
    (value >> 7) & 0xff,
    0x01 | ((value & 0x7f) << 1),
  );
}

function pes(pts: number, dts: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(19 + payload.length);
  out.set([0x00, 0x00, 0x01, 0xe0], 0);
  const length = 3 + 10 + payload.length;
  out[4] = (length >> 8) & 0xff;
  out[5] = length & 0xff;
  out[6] = 0x80;
  out[7] = 0xc0;
  out[8] = 10;
  const ptsBytes = timestamp(pts);
  const dtsBytes = timestamp(dts);
  ptsBytes[0] = (ptsBytes[0] & 0x0f) | 0x20;
  dtsBytes[0] = (dtsBytes[0] & 0x0f) | 0x10;
  out.set(ptsBytes, 9);
  out.set(dtsBytes, 14);
  out.set(payload, 19);
  return out;
}

function annexB(...nals: Uint8Array[]): Uint8Array {
  const parts: number[] = [];
  for (const nal of nals) parts.push(0, 0, 0, 1, ...nal);
  return Uint8Array.from(parts);
}

function psi(pid: number, section: Uint8Array): Uint8Array {
  const payload = new Uint8Array(184).fill(0xff);
  payload[0] = 0;
  payload.set(section, 1);
  return packet(pid, payload, true, 0);
}

describe('MPEG-TS demuxer', () => {
  it('stamps each video access unit with its own PES PTS/DTS', () => {
    const sps = new Uint8Array(Buffer.from('Z2QAH6zZQFAFuhAAAAMAEAAAAwPI8UKg', 'base64'));
    const pps = new Uint8Array(Buffer.from('aM48gA==', 'base64'));
    const pmtPid = 0x1000;

    const pat = Uint8Array.of(
      0x00,
      0xb0,
      0x0d,
      0x00,
      0x01,
      0xc1,
      0x00,
      0x00,
      0x00,
      0x01,
      0xe0 | (pmtPid >> 8),
      pmtPid & 0xff,
      0,
      0,
      0,
      0,
    );
    const pmt = Uint8Array.of(
      0x02,
      0xb0,
      0x12,
      0x00,
      0x01,
      0xc1,
      0x00,
      0x00,
      0xe0,
      0x01,
      0xf0,
      0x00,
      0x1b,
      0xe1,
      0x00,
      0xf0,
      0x00,
      0,
      0,
      0,
      0,
    );

    const firstPts = 900000;
    const firstDts = 898000;
    const secondPts = 903000;
    const secondDts = 901500;
    const firstAu = annexB(sps, pps, Uint8Array.of(0x65, 0x88, 0x84, 0x00));
    const secondAu = annexB(Uint8Array.of(0x41, 0x9a, 0x22, 0x00));

    const bytes: number[] = [];
    for (const p of [
      psi(0, pat),
      psi(pmtPid, pmt),
      ...packetize(0x100, pes(firstPts, firstDts, firstAu)),
      ...packetize(0x100, pes(secondPts, secondDts, secondAu)),
    ]) {
      bytes.push(...p);
    }

    let tracks: Track[] = [];
    const samples: Sample[] = [];
    const demuxer = new TsDemuxer({
      onTracks: (value) => {
        tracks = value;
      },
      onSample: (sample) => samples.push(sample),
    });
    demuxer.push(Uint8Array.from(bytes));
    demuxer.flush();

    expect(tracks).toHaveLength(1);
    expect(tracks[0]).toMatchObject({ kind: 'video', codec: 'avc', id: 1 });
    expect(samples).toHaveLength(2);
    expect(samples[0]).toMatchObject({ dts: firstDts, pts: firstPts, keyframe: true });
    // A couple of ticks may be lost to the 33-bit timestamp encoding fixture.
    expect(Math.abs(samples[1].dts - secondDts)).toBeLessThanOrEqual(2);
    expect(Math.abs(samples[1].pts - secondPts)).toBeLessThanOrEqual(2);
    expect(samples[1].keyframe).toBe(false);
  });
});
