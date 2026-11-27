/**
 * FLV demuxer.
 *
 * Handles plain FLV, HTTP-FLV and WS-FLV.
 * Supports AVC, HEVC (legacy codecId 12 and Enhanced-RTMP `hvc1` fourCC),
 * AAC, MP3 and onMetaData.
 */
import type { AudioTrack, Demuxer, DemuxerSink, Track, VideoTrack } from '../types';
import { ByteBuffer } from '../utils/buffer';
import { readAscii } from '../utils/bytes';
import { decodeAmf0All, type AmfObject } from '../protocol/amf0';
import { parseAvcC, parseHvcC, readI24 } from '../codec/config';
import { parseAudioSpecificConfig } from '../codec/aac';
import { isAvcKeyframe } from '../codec/h264';
import { isHevcKeyframe } from '../codec/h265';

const TAG_AUDIO = 8;
const TAG_VIDEO = 9;
const TAG_SCRIPT = 18;

export const FLV_TIMESCALE = 1000;

export type FlvTagHandler = (type: number, timestamp: number, data: Uint8Array) => void;

/** Splits a byte stream into FLV tags. */
export class FlvTagParser {
  private buf = new ByteBuffer();
  private headerParsed = false;

  constructor(private readonly onTag: FlvTagHandler) {}

  push(chunk: Uint8Array): void {
    this.buf.append(chunk);
    this.parse();
  }

  flush(): void {
    // No partial tag can be decoded; nothing to flush.
  }

  reset(): void {
    this.buf.clear();
    this.headerParsed = false;
  }

  private parse(): void {
    if (!this.headerParsed) {
      if (this.buf.length < 3) return;
      const magic = this.buf.peek(3)!;
      if (magic[0] === 0x46 && magic[1] === 0x4c && magic[2] === 0x56) {
        // 'FLV' — 9-byte header + 4-byte PreviousTagSize0
        if (this.buf.length < 13) return;
        this.buf.skip(13);
      }
      this.headerParsed = true;
    }

    for (;;) {
      const header = this.buf.peek(11);
      if (!header) return;

      const type = header[0];
      if (type !== TAG_AUDIO && type !== TAG_VIDEO && type !== TAG_SCRIPT) {
        // Lost sync; scan forward for a plausible tag type.
        this.buf.skip(1);
        continue;
      }

      const dataSize = (header[1] << 16) | (header[2] << 8) | header[3];
      const timestamp = ((header[7] << 24) | (header[4] << 16) | (header[5] << 8) | header[6]) >>> 0;
      const total = 11 + dataSize + 4;
      const full = this.buf.peek(total);
      if (!full) return;

      const data = full.subarray(11, 11 + dataSize);
      try {
        this.onTag(type, timestamp, data);
      } finally {
        this.buf.skip(total);
      }
    }
  }
}

export class FlvDemuxer implements Demuxer {
  readonly format = 'flv';

  private readonly parser: FlvTagParser;
  private videoTrack: VideoTrack | null = null;
  private audioTrack: AudioTrack | null = null;
  private meta: AmfObject = {};
  private warnedUnsupported = new Set<number>();

  constructor(private readonly sink: DemuxerSink) {
    this.parser = new FlvTagParser((type, ts, data) => this.handleTag(type, ts, data));
  }

  push(chunk: Uint8Array): void {
    this.parser.push(chunk);
  }

  /** Feed an already-demuxed FLV tag (for custom transports). */
  pushTag(type: number, timestamp: number, data: Uint8Array): void {
    this.handleTag(type, timestamp, data);
  }

  /** Duration in seconds from onMetaData, when the stream is a VOD file. */
  get duration(): number | undefined {
    const value = this.meta.duration;
    return typeof value === 'number' && value > 0 ? value : undefined;
  }

  flush(): void {
    this.parser.flush();
  }

  reset(): void {
    this.parser.reset();
    this.videoTrack = null;
    this.audioTrack = null;
    this.meta = {};
    this.warnedUnsupported.clear();
  }

  private tracks(): Track[] {
    const list: Track[] = [];
    if (this.videoTrack) list.push(this.videoTrack);
    if (this.audioTrack) list.push(this.audioTrack);
    return list;
  }

  private handleTag(type: number, timestamp: number, data: Uint8Array): void {
    if (type === TAG_VIDEO) this.handleVideo(timestamp, data);
    else if (type === TAG_AUDIO) this.handleAudio(timestamp, data);
    else if (type === TAG_SCRIPT) this.handleScript(data);
  }

  private handleScript(data: Uint8Array): void {
    try {
      const values = decodeAmf0All(data);
      if (
        values[0] === 'onMetaData' &&
        values[1] &&
        typeof values[1] === 'object' &&
        !Array.isArray(values[1])
      ) {
        this.meta = values[1] as AmfObject;
        if (this.videoTrack) this.applyMetaSize(this.videoTrack);
      }
    } catch {
      // Metadata is best-effort.
    }
  }

  private applyMetaSize(track: VideoTrack): void {
    if (typeof this.meta.width === 'number' && !track.width) track.width = this.meta.width;
    if (typeof this.meta.height === 'number' && !track.height) track.height = this.meta.height;
    if (typeof this.meta.framerate === 'number' && !track.fps) track.fps = this.meta.framerate;
  }

  private handleVideo(timestamp: number, data: Uint8Array): void {
    if (data.length < 2) return;
    const b0 = data[0];
    const frameType = b0 & 0x80 ? (b0 >> 4) & 0x07 : (b0 >> 4) & 0x0f;
    let codecId: number;
    let packetType: number;
    let cts = 0;
    let payload: Uint8Array | null = null;
    let sequence = false;

    if (b0 & 0x80) {
      // Enhanced RTMP: IsExHeader | FrameType | PacketType | FourCC
      packetType = b0 & 0x0f;
      if (data.length < 5) return;
      const fourcc = readAscii(data, 1, 5);
      codecId = fourcc === 'hvc1' ? 12 : fourcc === 'avc1' ? 7 : -1;
      if (codecId < 0) {
        this.warnOnce(1000 + data[1], `unsupported enhanced video fourCC ${fourcc}`);
        return;
      }
      if (packetType === 0) {
        sequence = true;
        payload = data.subarray(5);
      } else if (packetType === 1) {
        if (data.length < 8) return;
        cts = readI24(data, 5);
        payload = data.subarray(8);
      } else if (packetType === 3) {
        payload = data.subarray(5);
      } else {
        return;
      }
    } else {
      codecId = b0 & 0x0f;
      packetType = data[1];
      if (codecId === 7 || codecId === 12) {
        if (packetType === 0) {
          sequence = true;
          payload = data.subarray(5);
        } else if (packetType === 1) {
          cts = readI24(data, 2);
          payload = data.subarray(5);
        } else {
          return;
        }
      } else if (codecId === 2) {
        // Sorenson H.263 — not supported.
        this.warnOnce(2, 'Sorenson H.263 video is not supported');
        return;
      } else {
        this.warnOnce(codecId, `unsupported FLV video codec id ${codecId}`);
        return;
      }
    }

    if (sequence) {
      if (codecId === 7) this.configureAvc(payload!);
      else this.configureHevc(payload!);
      return;
    }
    if (!payload || payload.length === 0 || !this.videoTrack) return;

    const keyframe =
      frameType === 1 || (this.videoTrack.codec === 'avc' ? isAvcKeyframe(payload) : isHevcKeyframe(payload));

    this.sink.onSample({
      trackId: this.videoTrack.id,
      kind: 'video',
      dts: timestamp,
      pts: timestamp + cts,
      duration: 0,
      keyframe,
      data: payload.slice(),
    });
  }

  private configureAvc(config: Uint8Array): void {
    const parsed = parseAvcC(config);
    const info = parsed.info;
    const track: VideoTrack = {
      kind: 'video',
      id: 1,
      codec: 'avc',
      timescale: FLV_TIMESCALE,
      width: info?.width ?? 0,
      height: info?.height ?? 0,
      fps: info?.fps,
      codecPrivate: config.slice(),
      profile: info?.profile,
      level: info?.level,
    };
    this.applyMetaSize(track);
    this.videoTrack = track;
    this.sink.onTracks(this.tracks());
  }

  private configureHevc(config: Uint8Array): void {
    const parsed = parseHvcC(config);
    const info = parsed.info;
    const track: VideoTrack = {
      kind: 'video',
      id: 1,
      codec: 'hevc',
      timescale: FLV_TIMESCALE,
      width: info?.width ?? 0,
      height: info?.height ?? 0,
      codecPrivate: config.slice(),
      profile: info?.profileIdc,
      level: info?.levelIdc,
    };
    this.applyMetaSize(track);
    this.videoTrack = track;
    this.sink.onTracks(this.tracks());
  }

  private handleAudio(timestamp: number, data: Uint8Array): void {
    if (data.length < 2) return;
    const b0 = data[0];
    const soundFormat = (b0 >> 4) & 0x0f;
    const soundRateIndex = (b0 >> 2) & 0x03;
    const soundType = b0 & 0x01;

    if (soundFormat === 10) {
      // AAC
      const packetType = data[1];
      if (packetType === 0) {
        this.configureAac(data.subarray(2));
        return;
      }
      if (!this.audioTrack) return;
      this.sink.onSample({
        trackId: this.audioTrack.id,
        kind: 'audio',
        dts: timestamp,
        pts: timestamp,
        duration: 0,
        keyframe: true,
        data: data.slice(2),
      });
      return;
    }

    if (soundFormat === 7 || soundFormat === 8) {
      // G.711 A-law / mu-law (very common for IP cameras)
      const codec = soundFormat === 7 ? 'g711a' : 'g711u';
      if (!this.audioTrack || this.audioTrack.codec !== codec) {
        this.audioTrack = {
          kind: 'audio',
          id: 2,
          codec,
          timescale: FLV_TIMESCALE,
          sampleRate: 8000,
          channels: soundType + 1,
        };
        this.sink.onTracks(this.tracks());
      }
      this.sink.onSample({
        trackId: this.audioTrack.id,
        kind: 'audio',
        dts: timestamp,
        pts: timestamp,
        duration: 0,
        keyframe: true,
        data: data.slice(1),
      });
      return;
    }

    if (soundFormat === 2) {
      // MP3
      if (!this.audioTrack) {
        this.audioTrack = {
          kind: 'audio',
          id: 2,
          codec: 'mp3',
          timescale: FLV_TIMESCALE,
          sampleRate: [5512, 11025, 22050, 44100][soundRateIndex] ?? 44100,
          channels: soundType + 1,
        };
        this.sink.onTracks(this.tracks());
      }
      this.sink.onSample({
        trackId: this.audioTrack.id,
        kind: 'audio',
        dts: timestamp,
        pts: timestamp,
        duration: 0,
        keyframe: true,
        data: data.slice(1),
      });
      return;
    }

    if (soundFormat === 0 || soundFormat === 3) {
      this.warnOnce(20 + soundFormat, 'uncompressed FLV audio is not supported');
    }
  }

  private configureAac(asc: Uint8Array): void {
    const parsed = parseAudioSpecificConfig(asc);
    const track: AudioTrack = {
      kind: 'audio',
      id: 2,
      codec: 'aac',
      timescale: FLV_TIMESCALE,
      sampleRate: parsed.sampleRate,
      channels: parsed.channels,
      codecPrivate: asc.slice(),
    };
    this.audioTrack = track;
    this.sink.onTracks(this.tracks());
  }

  private warnOnce(key: number, message: string): void {
    if (this.warnedUnsupported.has(key)) return;
    this.warnedUnsupported.add(key);
    this.sink.onError?.(new Error(message));
  }
}
