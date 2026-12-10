/**
 * Fragmented MP4 muxer.
 *
 * Turns demuxer output (AVCC samples + avcC/hvcC/AudioSpecificConfig) into
 * standards-compliant fMP4 that MSE can append:
 *
 *   init segment: ftyp + moov (one track, mvex/trex)
 *   media segment: moof (mfhd/traf/tfhd/tfdt/trun) + mdat
 *
 * One track per init segment keeps SourceBuffer ownership simple.
 */
import type { AudioTrack, Sample, Track, VideoTrack } from '../types';
import { ByteWriter, box, concatBytes, fixed1616, fullBox } from '../utils/bytes';
import { avcCodecString, avcProfileLevel } from '../codec/h264';
import { hevcCodecCandidates, hevcCodecString } from '../codec/h265';
import { aacCodecString } from '../codec/aac';

const MATRIX = [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000];
const MOVIE_TIMESCALE = 1000;

function writeMatrix(w: ByteWriter): void {
  for (const v of MATRIX) w.u32(v);
}

function makeFtyp(): Uint8Array {
  const w = new ByteWriter();
  w.fourcc('iso5');
  w.u32(512);
  for (const b of ['iso5', 'iso6', 'mp41', 'avc1', 'hvc1']) w.fourcc(b);
  return box('ftyp', w.toUint8Array());
}

function makeMvhd(): Uint8Array {
  const w = new ByteWriter();
  // creation, modification
  w.u32(0).u32(0);
  w.u32(MOVIE_TIMESCALE).u32(0); // duration: 0 = fragmented
  w.u32(0x00010000); // rate 1.0
  w.u16(0x0100); // volume 1.0
  w.u16(0); // reserved
  w.u32(0).u32(0); // reserved
  writeMatrix(w);
  for (let i = 0; i < 6; i++) w.u32(0); // pre_defined
  w.u32(3); // next_track_ID
  return fullBox('mvhd', 0, 0, w.toUint8Array());
}

function makeTkhd(track: Track, trackId: number): Uint8Array {
  const w = new ByteWriter();
  w.u32(0).u32(0);
  w.u32(trackId);
  w.u32(0); // reserved
  w.u32(0); // duration
  w.u32(0).u32(0); // reserved
  w.u16(0); // layer
  w.u16(0); // alternate_group
  w.u16(track.kind === 'audio' ? 0x0100 : 0);
  w.u16(0); // reserved
  writeMatrix(w);
  w.u32(track.kind === 'video' ? fixed1616(track.width) : 0);
  w.u32(track.kind === 'video' ? fixed1616(track.height) : 0);
  return fullBox('tkhd', 0, 0x000003, w.toUint8Array());
}

function makeMdhd(track: Track): Uint8Array {
  const w = new ByteWriter();
  w.u32(0).u32(0);
  w.u32(track.timescale);
  w.u32(0); // duration
  w.u16(0x55c4); // 'und'
  w.u16(0);
  return fullBox('mdhd', 0, 0, w.toUint8Array());
}

function makeHdlr(track: Track): Uint8Array {
  const w = new ByteWriter();
  w.u32(0);
  w.fourcc(track.kind === 'video' ? 'vide' : 'soun');
  w.u32(0).u32(0).u32(0);
  w.cstring(track.kind === 'video' ? 'VideoHandler' : 'SoundHandler');
  return fullBox('hdlr', 0, 0, w.toUint8Array());
}

function makeVmhd(): Uint8Array {
  const w = new ByteWriter();
  w.u16(0); // graphicsmode
  w.u16(0).u16(0).u16(0); // opcolor
  return fullBox('vmhd', 0, 1, w.toUint8Array());
}

function makeSmhd(): Uint8Array {
  const w = new ByteWriter();
  w.u16(0); // balance
  w.u16(0); // reserved
  return fullBox('smhd', 0, 0, w.toUint8Array());
}

function makeDinf(): Uint8Array {
  return box('dinf', fullBox('dref', 0, 0, u32Buf(1), fullBox('url ', 0, 1)));
}

function u32Buf(v: number): Uint8Array {
  const w = new ByteWriter(4);
  w.u32(v);
  return w.toUint8Array();
}

function visualSampleEntry(type: string, track: VideoTrack, ext: Uint8Array): Uint8Array {
  const w = new ByteWriter();
  w.raw(new Uint8Array(6)); // reserved
  w.u16(1); // data_reference_index
  w.u16(0); // pre_defined
  w.u16(0); // reserved
  w.u32(0).u32(0).u32(0); // pre_defined[3]
  w.u16(track.width || 1920);
  w.u16(track.height || 1080);
  w.u32(0x00480000); // 72 dpi
  w.u32(0x00480000);
  w.u32(0);
  w.u16(1); // frame_count
  w.raw(new Uint8Array(32)); // compressorname
  w.u16(0x0018); // depth
  w.i16(-1); // pre_defined
  return box(type, w.toUint8Array(), ext);
}

function audioSampleEntry(track: AudioTrack, ext: Uint8Array): Uint8Array {
  const w = new ByteWriter();
  w.raw(new Uint8Array(6));
  w.u16(1);
  w.u32(0).u32(0);
  w.u16(track.channels || 2);
  w.u16(16); // samplesize
  w.u16(0);
  w.u16(0);
  w.u32((track.sampleRate || 44100) << 16);
  return box('mp4a', w.toUint8Array(), ext);
}

function descriptor(tag: number, payload: Uint8Array): Uint8Array {
  const lenBytes: number[] = [];
  let len = payload.length;
  // 7-bit varint, most significant first, high bit = continuation.
  do {
    lenBytes.unshift(len & 0x7f);
    len >>= 7;
  } while (len > 0);
  for (let i = 0; i < lenBytes.length - 1; i++) lenBytes[i] |= 0x80;
  return concatBytes(Uint8Array.of(tag, ...lenBytes), payload);
}

function makeEsds(track: AudioTrack): Uint8Array {
  const w = new ByteWriter();
  if (track.codec === 'mp3') {
    // MPEG-1/2 audio (MP3) in an MP4 `mp4a` sample entry uses object type
    // indication 0x6B and no DecoderSpecificInfo.
    w.u8(0x6b);
  } else {
    w.u8(0x40); // MPEG-4 audio
  }
  w.u8(0x15); // audio stream
  w.u24(0); // bufferSizeDB
  w.u32(track.sampleRate * track.channels * 2); // maxBitrate
  w.u32(track.sampleRate * track.channels * 2); // avgBitrate

  const dsi =
    track.codec === 'mp3' ? undefined : descriptor(0x05, track.codecPrivate ?? Uint8Array.of(0x11, 0x90));
  const dcd = descriptor(0x04, concatBytes(w.toUint8Array(), dsi));

  const es = new ByteWriter();
  es.u16(1); // ES_ID
  es.u8(0); // flags
  const esPayload = concatBytes(es.toUint8Array(), dcd, descriptor(0x06, Uint8Array.of(0x02)));
  return fullBox('esds', 0, 0, descriptor(0x03, esPayload));
}

function makeStsd(track: Track): Uint8Array {
  let entry: Uint8Array;
  if (track.kind === 'video') {
    entry = visualSampleEntry(
      track.codec === 'hevc' ? 'hvc1' : 'avc1',
      track,
      box(track.codec === 'hevc' ? 'hvcC' : 'avcC', track.codecPrivate),
    );
  } else {
    entry = audioSampleEntry(track, makeEsds(track));
  }
  return fullBox('stsd', 0, 0, u32Buf(1), entry);
}

function makeStbl(track: Track): Uint8Array {
  const emptyTable = (type: string) => fullBox(type, 0, 0, u32Buf(0));
  const stsz = (() => {
    const w = new ByteWriter();
    w.u32(0);
    w.u32(0);
    return fullBox('stsz', 0, 0, w.toUint8Array());
  })();
  return box('stbl', makeStsd(track), emptyTable('stts'), emptyTable('stsc'), stsz, emptyTable('stco'));
}

function makeMinf(track: Track): Uint8Array {
  return box('minf', track.kind === 'video' ? makeVmhd() : makeSmhd(), makeDinf(), makeStbl(track));
}

function makeMvex(trackId: number): Uint8Array {
  const w = new ByteWriter();
  w.u32(trackId);
  w.u32(1); // default_sample_description_index
  w.u32(0); // default_sample_duration
  w.u32(0); // default_sample_size
  w.u32(0); // default_sample_flags
  return box('mvex', fullBox('trex', 0, 0, w.toUint8Array()));
}

export function buildInitSegment(track: Track): Uint8Array {
  const trackId = track.id || 1;
  const moov = box(
    'moov',
    makeMvhd(),
    box('trak', makeTkhd(track, trackId), box('mdia', makeMdhd(track), makeHdlr(track), makeMinf(track))),
    makeMvex(trackId),
  );
  return concatBytes(makeFtyp(), moov);
}

export function videoMimeType(track: VideoTrack): string {
  const codec =
    track.codec === 'hevc' ? hevcCodecString(track.codecPrivate) : avcCodecString(track.codecPrivate);
  return `video/mp4; codecs="${codec}"`;
}

export function audioMimeType(track: AudioTrack): string {
  if (track.codec === 'g711a') return 'audio/mp4; codecs="alaw"';
  if (track.codec === 'g711u') return 'audio/mp4; codecs="ulaw"';
  if (track.codec === 'opus') return 'audio/mp4; codecs="opus"';
  if (track.codec === 'mp3') return 'audio/mp4; codecs="mp4a.6B"';
  const codec = track.codec === 'aac' ? aacCodecString(track.codecPrivate) : 'mp4a.40.34';
  return `audio/mp4; codecs="${codec}"`;
}

export function mimeTypeFor(track: Track): string {
  return track.kind === 'video' ? videoMimeType(track) : audioMimeType(track);
}

/** Support-check candidates, most specific first (HEVC constraint variants). */
export function mimeTypeCandidatesFor(track: Track): string[] {
  if (track.kind === 'video' && track.codec === 'hevc') {
    return hevcCodecCandidates(track.codecPrivate).map((codec) => `video/mp4; codecs="${codec}"`);
  }
  return [mimeTypeFor(track)];
}

export function codecLabel(track: Track): string {
  if (track.kind === 'video') {
    if (track.codec === 'hevc') return `HEVC (${hevcCodecString(track.codecPrivate)})`;
    const { profile, level } = avcProfileLevel(track.codecPrivate);
    return `H.264 (avc1.${profile.toString(16).padStart(2, '0')}${level.toString(16).padStart(2, '0')})`;
  }
  if (track.codec === 'aac') return 'AAC';
  if (track.codec === 'g711a') return 'G.711 A-law';
  if (track.codec === 'g711u') return 'G.711 μ-law';
  return track.codec.toUpperCase();
}

interface TrunEntry {
  duration: number;
  size: number;
  flags: number;
  cts: number;
}

function defaultDuration(track: Track): number {
  if (track.kind === 'video') {
    const fps = track.fps && track.fps > 1 ? track.fps : 25;
    return Math.max(1, Math.round(track.timescale / fps));
  }
  return Math.max(1, Math.round((1024 * track.timescale) / (track.sampleRate || 48000)));
}

function makeMoof(
  sequenceNumber: number,
  track: Track,
  baseDecodeTime: number,
  entries: TrunEntry[],
  dataOffset: number,
): Uint8Array {
  const mfhd = (() => {
    const w = new ByteWriter();
    w.u32(sequenceNumber);
    return fullBox('mfhd', 0, 0, w.toUint8Array());
  })();

  const tfhd = (() => {
    const w = new ByteWriter();
    w.u32(track.id || 1);
    return fullBox('tfhd', 0, 0x020000, w.toUint8Array());
  })();

  const tfdt = (() => {
    const w = new ByteWriter();
    w.u64(baseDecodeTime);
    return fullBox('tfdt', 1, 0, w.toUint8Array());
  })();

  const trun = (() => {
    const w = new ByteWriter();
    w.u32(entries.length);
    w.i32(dataOffset);
    for (const e of entries) {
      w.u32(e.duration);
      w.u32(e.size);
      w.u32(e.flags);
      w.i32(e.cts);
    }
    return fullBox('trun', 1, 0x000f01, w.toUint8Array());
  })();

  return box('moof', mfhd, box('traf', tfhd, tfdt, trun));
}

/**
 * Builds media segments for a single track.
 */
export class Fmp4Muxer {
  private sequence = 1;
  private ptsReliable = true;
  private readonly fallbackDuration: number;

  constructor(readonly track: Track) {
    this.fallbackDuration = defaultDuration(track);
  }

  initSegment(): Uint8Array {
    return buildInitSegment(this.track);
  }

  reset(): void {
    this.sequence = 1;
    this.ptsReliable = true;
  }

  /** Build one moof+mdat segment from samples sorted by dts. */
  fragment(samples: Sample[]): Uint8Array {
    if (samples.length === 0) return new Uint8Array(0);
    const normalized = this.normalize(samples);
    const baseTime = normalized[0].dts;

    // Some HLS encoders emit duplicate presentation timestamps. MSE then
    // coalesces or drops frames, which looks like judder. Once a duplicate is
    // seen, fall back to decode order (CTS = 0) for this track, matching the
    // conservative behavior of mature HLS players.
    if (this.ptsReliable && new Set(normalized.map((s) => s.pts)).size !== normalized.length) {
      this.ptsReliable = false;
    }

    const entries: TrunEntry[] = normalized.map((s) => ({
      duration: s.duration > 0 ? Math.round(s.duration) : this.fallbackDuration,
      size: s.data.length,
      flags: s.keyframe ? 0x02000000 : 0x01010000,
      cts: this.ptsReliable ? Math.round(s.pts - s.dts) : 0,
    }));

    const seq = this.sequence++;
    const probe = makeMoof(seq, this.track, baseTime, entries, 0);
    const dataOffset = probe.length + 8;

    const moof = makeMoof(seq, this.track, baseTime, entries, dataOffset);
    const mdat = box('mdat', ...normalized.map((s) => s.data));
    return concatBytes(moof, mdat);
  }

  /** Ensure dts strictly increases; a non-monotonic DTS makes MSE stall. */
  private normalize(samples: Sample[]): Sample[] {
    if (samples.length <= 1) return samples;
    const sorted = [...samples].sort((a, b) => a.dts - b.dts);
    let last = sorted[0].dts;
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i].dts <= last) sorted[i] = { ...sorted[i], dts: last + 1 };
      last = sorted[i].dts;
    }
    return sorted;
  }
}
