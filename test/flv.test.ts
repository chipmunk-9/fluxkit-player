import { describe, expect, it } from 'vitest';
import { FlvDemuxer } from '../src/demux/flv';
import { buildAvcC, parseAvcSps } from '../src/codec/h264';
import type { Sample, Track } from '../src/types';

const SPS_B64 = 'Z2QAH6zZQFAFuhAAAAMAEAAAAwPI8UKg';
const PPS_B64 = 'aM48gA==';

function b64(input: string): Uint8Array {
  return new Uint8Array(Buffer.from(input, 'base64'));
}

function avcC(): Uint8Array {
  const sps = b64(SPS_B64);
  return buildAvcC([sps], [b64(PPS_B64)], parseAvcSps(sps));
}

function tag(type: number, timestamp: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(11 + payload.length + 4);
  out[0] = type;
  out[1] = (payload.length >>> 16) & 0xff;
  out[2] = (payload.length >>> 8) & 0xff;
  out[3] = payload.length & 0xff;
  out[4] = (timestamp >>> 16) & 0xff;
  out[5] = (timestamp >>> 8) & 0xff;
  out[6] = timestamp & 0xff;
  out[7] = (timestamp >>> 24) & 0xff;
  out.set(payload, 11);
  const size = 11 + payload.length;
  const view = new DataView(out.buffer);
  view.setUint32(11 + payload.length, size);
  return out;
}

function flvHeader(): Uint8Array {
  return Uint8Array.of(0x46, 0x4c, 0x56, 1, 5, 0, 0, 0, 9, 0, 0, 0, 0);
}

/** One IDR NAL unit, AVCC framed. */
function idrSample(): Uint8Array {
  const nal = Uint8Array.of(0x65, 0x88, 0x84, 0x00);
  const out = new Uint8Array(4 + nal.length);
  new DataView(out.buffer).setUint32(0, nal.length);
  out.set(nal, 4);
  return out;
}

describe('FLV demuxer', () => {
  it('parses AVC + AAC configuration and keyframes', () => {
    const tracks: Track[] = [];
    const samples: Sample[] = [];
    const demuxer = new FlvDemuxer({
      onTracks: (t) => {
        tracks.length = 0;
        tracks.push(...t);
      },
      onSample: (s) => samples.push(s),
    });

    const config = avcC();
    const videoHeader = new Uint8Array(5 + config.length);
    videoHeader[0] = 0x17; // keyframe + AVC
    videoHeader[1] = 0x00; // sequence header
    videoHeader.set(config, 5);

    const keyframe = new Uint8Array(5 + idrSample().length);
    keyframe[0] = 0x17;
    keyframe[1] = 0x01;
    keyframe.set(idrSample(), 5);

    const audioConfig = Uint8Array.of(0xaf, 0x00, 0x12, 0x10);
    const audioFrame = Uint8Array.of(0xaf, 0x01, 0x21, 0x10, 0x05);

    const bytes = new Uint8Array(
      flvHeader().length +
        tag(9, 0, videoHeader).length +
        tag(9, 40, keyframe).length +
        tag(8, 0, audioConfig).length +
        tag(8, 23, audioFrame).length,
    );
    let offset = 0;
    for (const part of [
      flvHeader(),
      tag(9, 0, videoHeader),
      tag(9, 40, keyframe),
      tag(8, 0, audioConfig),
      tag(8, 23, audioFrame),
    ]) {
      bytes.set(part, offset);
      offset += part.length;
    }

    // Feed in awkward chunks to exercise the ring buffer.
    for (let i = 0; i < bytes.length; i += 7) demuxer.push(bytes.subarray(i, i + 7));

    expect(tracks.map((t) => t.kind)).toEqual(['video', 'audio']);
    const video = tracks[0];
    expect(video.kind).toBe('video');
    if (video.kind === 'video') {
      expect(video.codec).toBe('avc');
      expect(video.width).toBeGreaterThan(0);
      expect(video.height).toBeGreaterThan(0);
      expect(video.timescale).toBe(1000);
    }
    const audio = tracks[1];
    expect(audio.kind).toBe('audio');
    if (audio.kind === 'audio') {
      expect(audio.codec).toBe('aac');
      expect(audio.sampleRate).toBe(44100);
      expect(audio.channels).toBe(2);
    }

    expect(samples).toHaveLength(2);
    expect(samples[0].kind).toBe('video');
    expect(samples[0].keyframe).toBe(true);
    expect(samples[0].dts).toBe(40);
    expect(samples[1].kind).toBe('audio');
    expect(samples[1].dts).toBe(23);
  });

  it('detects G.711 A-law audio from IP cameras', () => {
    const tracks: Track[] = [];
    const samples: Sample[] = [];
    const demuxer = new FlvDemuxer({
      onTracks: (t) => {
        tracks.length = 0;
        tracks.push(...t);
      },
      onSample: (s) => samples.push(s),
    });

    // soundFormat=7, rate=0, 16-bit, mono, then raw A-law bytes
    const audio = Uint8Array.of(0x72, 0xd5, 0x55, 0xd5);
    demuxer.pushTag(8, 120, audio);

    expect(tracks).toHaveLength(1);
    expect(tracks[0].kind).toBe('audio');
    if (tracks[0].kind === 'audio') {
      expect(tracks[0].codec).toBe('g711a');
      expect(tracks[0].sampleRate).toBe(8000);
      expect(tracks[0].channels).toBe(1);
    }
    expect(samples).toHaveLength(1);
    expect(samples[0].data).toEqual(Uint8Array.of(0xd5, 0x55, 0xd5));
    expect(samples[0].dts).toBe(120);
  });

  it('handles Enhanced-RTMP HEVC fourCC tags', () => {
    const tracks: Track[] = [];
    const samples: Sample[] = [];
    const demuxer = new FlvDemuxer({
      onTracks: (t) => {
        tracks.length = 0;
        tracks.push(...t);
      },
      onSample: (s) => samples.push(s),
    });

    // Enhanced-RTMP sequence start: IsExHeader | keyframe | packetType 0 | 'hvc1'
    const header = Uint8Array.of(0x90, 0x68, 0x76, 0x63, 0x31);
    const withPayload = new Uint8Array(header.length + 4);
    withPayload.set(header);
    demuxer.pushTag(9, 0, withPayload);

    // No valid hvcC yet, so no track — but the parser must not throw.
    expect(samples).toHaveLength(0);
  });
});
