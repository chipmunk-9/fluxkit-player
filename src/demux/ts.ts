/**
 * MPEG-TS demuxer used for HLS.
 *
 * Reads PAT/PMT, reassembles PES packets, converts Annex-B NAL units into
 * AVCC access units and ADTS AAC into raw frames. Produces 90 kHz timestamps.
 */
import type { AudioTrack, Demuxer, DemuxerSink, Track, VideoTrack } from '../types';
import { ByteBuffer } from '../utils/buffer';
import { parseAdts, buildAudioSpecificConfig } from '../codec/aac';
import { splitAnnexB, nalsToAvcc, buildAvcC, parseAvcSps } from '../codec/h264';
import { buildHvcC, parseHevcSps } from '../codec/h265';

export const TS_TIMESCALE = 90000;
const PACKET_188 = 188;

type StreamCodec = 'avc' | 'hevc' | 'aac';

interface StreamState {
  pid: number;
  kind: 'video' | 'audio';
  codec: StreamCodec;
  acc: PesAccumulator;
  lastRawDts: number;
  wrapOffset: number;
  // video AU assembly
  auNals: Uint8Array[];
  auHasVcl: boolean;
  auPts: number;
  auDts: number;
  auIndex: number;
  curPesPts: number;
  curPesDts: number;
  frameDuration: number;
  sps?: Uint8Array;
  pps?: Uint8Array;
  vps?: Uint8Array;
}

function sameBytes(a?: Uint8Array, b?: Uint8Array): boolean {
  if (a === b) return true;
  if (!a || !b || a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function readTimestamp(data: Uint8Array, offset: number): number {
  const b0 = data[offset];
  const b1 = data[offset + 1];
  const b2 = data[offset + 2];
  const b3 = data[offset + 3];
  const b4 = data[offset + 4];
  return (
    ((b0 >> 1) & 0x07) * 0x40000000 + (b1 << 22) + (((b2 >> 1) & 0x7f) << 15) + (b3 << 7) + ((b4 >> 1) & 0x7f)
  );
}

class PesAccumulator {
  private buf = new ByteBuffer(8192);
  private parsed = false;
  private invalid = false;
  private payloadOffset = 9;
  private declaredLength = 0;
  pts = -1;
  dts = -1;

  get length(): number {
    return this.buf.length;
  }

  get hasData(): boolean {
    return this.buf.length > 0;
  }

  reset(): void {
    this.buf.clear();
    this.parsed = false;
    this.invalid = false;
    this.payloadOffset = 9;
    this.declaredLength = 0;
    this.pts = -1;
    this.dts = -1;
  }

  push(data: Uint8Array): void {
    this.buf.append(data);
    if (!this.parsed) this.parseHeader();
  }

  get complete(): boolean {
    return this.parsed && this.declaredLength > 0 && this.buf.length >= 6 + this.declaredLength;
  }

  private parseHeader(): void {
    if (this.parsed || this.invalid || this.buf.length < 9) return;
    const head = this.buf.peek(9)!;
    if (head[0] !== 0 || head[1] !== 0 || head[2] !== 1) {
      this.invalid = true;
      return;
    }
    this.declaredLength = (head[4] << 8) | head[5];
    const flags = head[7];
    const headerDataLength = head[8];
    this.payloadOffset = 9 + headerDataLength;
    if (flags & 0x80) {
      if (this.buf.length < 14) return;
      const ptsBytes = this.buf.peek(14)!;
      this.pts = readTimestamp(ptsBytes, 9);
      if (flags & 0x40) {
        if (this.buf.length < 19) return;
        const dtsBytes = this.buf.peek(19)!;
        this.dts = readTimestamp(dtsBytes, 14);
      } else {
        this.dts = this.pts;
      }
    } else {
      this.dts = -1;
    }
    this.parsed = true;
  }

  takePayload(): Uint8Array {
    const all = this.buf.peek(this.buf.length)!;
    const end = this.declaredLength > 0 ? Math.min(all.length, 6 + this.declaredLength) : all.length;
    const payload = all.slice(Math.min(this.payloadOffset, end), end);
    this.reset();
    return payload;
  }
}

export class TsDemuxer implements Demuxer {
  readonly format = 'ts';

  private buf = new ByteBuffer(64 * 1024);
  private packetSize = PACKET_188;
  private syncOffset = 0;
  private synced = false;

  private pmtPid = -1;
  private readonly streams = new Map<number, StreamState>();
  private readonly tracks = new Map<number, Track>();
  private videoPid = -1;
  private audioPid = -1;
  private warned = new Set<string>();

  constructor(private readonly sink: DemuxerSink) {}

  push(chunk: Uint8Array): void {
    this.buf.append(chunk);
    this.parse();
  }

  flush(): void {
    for (const state of this.streams.values()) {
      if (state.acc.hasData) this.finishPes(state);
      if (state.kind === 'video') this.flushAu(state);
    }
  }

  reset(): void {
    this.buf.clear();
    this.streams.clear();
    this.tracks.clear();
    this.pmtPid = -1;
    this.videoPid = -1;
    this.audioPid = -1;
    this.synced = false;
    this.warned.clear();
  }

  private parse(): void {
    if (!this.synced) {
      if (!this.detectPacketSize()) return;
      this.synced = true;
    }

    while (this.buf.length >= this.packetSize) {
      const packet = this.buf.peek(this.packetSize)!;
      if (packet[this.syncOffset] !== 0x47) {
        if (!this.resync()) return;
        continue;
      }
      this.consumePacket(packet);
      this.buf.skip(this.packetSize);
    }
  }

  private detectPacketSize(): boolean {
    const buf = this.buf.peek(Math.min(this.buf.length, PACKET_188 * 4))!;
    const candidates = [
      { size: 188, offset: 0 },
      { size: 192, offset: 4 },
    ];
    for (const c of candidates) {
      if (buf.length <= c.offset) continue;
      if (buf[c.offset] !== 0x47) continue;
      if (buf.length >= c.size + c.offset && buf[c.size + c.offset] !== 0x47) continue;
      this.packetSize = c.size;
      this.syncOffset = c.offset;
      return true;
    }
    // Scan for the next sync byte.
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] === 0x47) {
        this.buf.skip(i);
        this.packetSize = 188;
        this.syncOffset = 0;
        return true;
      }
    }
    this.buf.skip(this.buf.length);
    return false;
  }

  private resync(): boolean {
    const view = this.buf.peek(this.buf.length)!;
    for (let i = 1; i < view.length; i++) {
      if (view[i] === 0x47) {
        this.buf.skip(i);
        return true;
      }
    }
    this.buf.skip(view.length);
    return false;
  }

  private consumePacket(packet: Uint8Array): void {
    const off = this.syncOffset;
    if (packet[off + 1] & 0x80) return; // transport_error_indicator
    const pusi = (packet[off + 1] & 0x40) !== 0;
    const pid = ((packet[off + 1] & 0x1f) << 8) | packet[off + 2];
    const scrambling = (packet[off + 3] >> 6) & 0x3;
    if (scrambling !== 0) {
      this.warnOnce('scrambled', 'scrambled MPEG-TS packets are not supported');
      return;
    }
    const adaptation = (packet[off + 3] >> 4) & 0x3;
    if (adaptation === 0) return;
    const hasPayload = (packet[off + 3] & 0x10) !== 0;
    if (!hasPayload) return;

    let payloadStart = off + 4;
    if (adaptation === 3) {
      const adaptationLength = packet[payloadStart];
      payloadStart += 1 + adaptationLength;
    }
    const packetEnd = off + 188;
    if (payloadStart >= packetEnd) return;
    const payload = packet.subarray(payloadStart, packetEnd);

    if (pid === 0 || pid === this.pmtPid) {
      if (pusi) this.handleSection(pid, payload);
      return;
    }

    const state = this.streams.get(pid);
    if (!state) return;

    if (pusi) {
      if (state.acc.hasData) this.finishPes(state);
      state.acc.reset();
      state.acc.push(payload);
    } else if (state.acc.hasData) {
      state.acc.push(payload);
    }
    if (state.acc.complete) this.finishPes(state);
  }

  private handleSection(pid: number, payload: Uint8Array): void {
    if (payload.length < 4) return;
    const pointer = payload[0];
    const data = payload.subarray(1 + pointer);
    if (data.length < 8) return;
    const tableId = data[0];
    if (pid === 0 && tableId === 0x00) {
      const sectionLength = ((data[1] & 0x0f) << 8) | data[2];
      const end = Math.min(3 + sectionLength - 4, data.length);
      for (let off = 8; off + 4 <= end; off += 4) {
        const program = (data[off] << 8) | data[off + 1];
        const nextPid = ((data[off + 2] & 0x1f) << 8) | data[off + 3];
        if (program !== 0) {
          this.pmtPid = nextPid;
          return;
        }
      }
    } else if (pid === this.pmtPid && tableId === 0x02) {
      this.parsePmt(data);
    }
  }

  private parsePmt(data: Uint8Array): void {
    if (data.length < 12) return;
    const sectionLength = ((data[1] & 0x0f) << 8) | data[2];
    const end = Math.min(3 + sectionLength - 4, data.length);
    const programInfoLength = ((data[10] & 0x0f) << 8) | data[11];
    let off = 12 + programInfoLength;
    while (off + 5 <= end) {
      const streamType = data[off];
      const pid = ((data[off + 1] & 0x1f) << 8) | data[off + 2];
      const esInfoLength = ((data[off + 3] & 0x0f) << 8) | data[off + 4];
      off += 5 + esInfoLength;
      if (streamType === 0x1b) this.addStream(pid, 'video', 'avc');
      else if (streamType === 0x24) this.addStream(pid, 'video', 'hevc');
      else if (streamType === 0x0f) this.addStream(pid, 'audio', 'aac');
      else if (streamType === 0x03 || streamType === 0x04) {
        this.warnOnce('mp3', 'MP3 audio in MPEG-TS is not supported');
      }
    }
  }

  private addStream(pid: number, kind: 'video' | 'audio', codec: StreamCodec): void {
    if (this.streams.has(pid)) return;
    if (kind === 'video' && this.videoPid >= 0) return;
    if (kind === 'audio' && this.audioPid >= 0) return;
    if (kind === 'video') this.videoPid = pid;
    else this.audioPid = pid;
    this.streams.set(pid, {
      pid,
      kind,
      codec,
      acc: new PesAccumulator(),
      lastRawDts: -1,
      wrapOffset: 0,
      auNals: [],
      auHasVcl: false,
      auPts: 0,
      auDts: 0,
      auIndex: 0,
      curPesPts: 0,
      curPesDts: 0,
      frameDuration: 3600,
    });
  }

  private finishPes(state: StreamState): void {
    const rawDts = state.acc.dts;
    const rawPts = state.acc.pts;
    const payload = state.acc.takePayload();
    if (payload.length === 0) return;

    let dts: number;
    let pts: number;
    if (rawDts >= 0) {
      dts = this.unwrap(state, rawDts);
      pts = rawPts >= 0 ? rawPts + state.wrapOffset : dts;
    } else {
      dts = state.auDts || 0;
      pts = dts;
    }

    if (state.kind === 'video') this.handleVideoPes(state, payload, pts, dts);
    else this.handleAudioPes(state, payload, pts);
  }

  private unwrap(state: StreamState, raw: number): number {
    if (state.lastRawDts < 0) {
      state.lastRawDts = raw;
      return raw;
    }
    const delta = raw - state.lastRawDts;
    // `1 << 32` is 1 in JavaScript (shift counts wrap at 32), so use the
    // actual 33-bit MPEG-TS range. The old shift silently moved every
    // timestamp by -2 ticks and scrambled B-frame presentation times.
    if (delta < -0x100000000) state.wrapOffset += 0x200000000;
    else if (delta > 0x100000000) state.wrapOffset -= 0x200000000;
    state.lastRawDts = raw;
    return raw + state.wrapOffset;
  }

  private handleVideoPes(state: StreamState, payload: Uint8Array, pts: number, dts: number): void {
    // A pending access unit belongs to the *previous* PES. Flush it before
    // replacing the PES timestamps, otherwise every frame is stamped with the
    // next frame's PTS/DTS and B-frame reordering is scrambled.
    if (state.auHasVcl) this.flushAu(state);

    state.curPesPts = pts;
    state.curPesDts = dts;
    state.auIndex = 0;

    const nals = splitAnnexB(payload);
    for (const nal of nals) {
      if (nal.length === 0) continue;
      const type = state.codec === 'avc' ? nal[0] & 0x1f : (nal[0] >> 1) & 0x3f;

      if (state.codec === 'avc') {
        if (type === 7) {
          state.sps = nal;
          this.maybeBuildVideoTrack(state);
          continue;
        }
        if (type === 8) {
          state.pps = nal;
          this.maybeBuildVideoTrack(state);
          continue;
        }
      } else {
        if (type === 32) {
          state.vps = nal;
          this.maybeBuildVideoTrack(state);
          continue;
        }
        if (type === 33) {
          state.sps = nal;
          this.maybeBuildVideoTrack(state);
          continue;
        }
        if (type === 34) {
          state.pps = nal;
          this.maybeBuildVideoTrack(state);
          continue;
        }
      }

      const isVcl = state.codec === 'avc' ? type >= 1 && type <= 5 : type <= 31;
      if (!isVcl) {
        // Parameter sets / SEI / AUD after slices begin the next access unit.
        if (state.auHasVcl) this.flushAu(state);
        state.auNals.push(nal);
        continue;
      }
      if (state.auHasVcl) this.flushAu(state);
      state.auNals.push(nal);
      state.auHasVcl = true;
    }
  }

  private maybeBuildVideoTrack(state: StreamState): void {
    if (!state.sps || !state.pps) return;

    let track: VideoTrack | null = null;
    if (state.codec === 'avc') {
      const info = parseAvcSps(state.sps);
      const config = buildAvcC([state.sps], [state.pps], info);
      track = {
        kind: 'video',
        id: 1,
        codec: 'avc',
        timescale: TS_TIMESCALE,
        width: info.width,
        height: info.height,
        fps: info.fps,
        codecPrivate: config,
        profile: info.profile,
        level: info.level,
      };
      state.frameDuration = Math.round(TS_TIMESCALE / (info.fps && info.fps > 1 ? info.fps : 25));
    } else {
      if (!state.vps) return;
      const info = parseHevcSps(state.sps);
      const config = buildHvcC(info, state.vps, state.sps, state.pps);
      track = {
        kind: 'video',
        id: 1,
        codec: 'hevc',
        timescale: TS_TIMESCALE,
        width: info.width,
        height: info.height,
        codecPrivate: config,
        profile: info.profileIdc,
        level: info.levelIdc,
      };
      state.frameDuration = Math.round(TS_TIMESCALE / 25);
    }
    const previous = this.tracks.get(1);
    if (
      previous?.kind === 'video' &&
      previous.codec === track.codec &&
      previous.width === track.width &&
      previous.height === track.height &&
      sameBytes(previous.codecPrivate, track.codecPrivate)
    ) {
      return;
    }
    this.tracks.set(1, track);
    this.sink.onTracks([...this.tracks.values()]);
  }

  private flushAu(state: StreamState): void {
    if (!state.auHasVcl || state.auNals.length === 0) {
      state.auNals = [];
      state.auHasVcl = false;
      return;
    }
    const data = nalsToAvcc(state.auNals);
    const pts = state.auIndex === 0 ? state.curPesPts : state.curPesPts + state.auIndex * state.frameDuration;
    const dts = state.auIndex === 0 ? state.curPesDts : state.curPesDts + state.auIndex * state.frameDuration;
    const firstVcl = state.auNals.find((n) => {
      const t = state.codec === 'avc' ? n[0] & 0x1f : (n[0] >> 1) & 0x3f;
      return state.codec === 'avc' ? t >= 1 && t <= 5 : t <= 31;
    });
    let keyframe = false;
    if (firstVcl) {
      const t = state.codec === 'avc' ? firstVcl[0] & 0x1f : (firstVcl[0] >> 1) & 0x3f;
      keyframe = state.codec === 'avc' ? t === 5 : t >= 16 && t <= 23;
    }
    this.sink.onSample({
      trackId: 1,
      kind: 'video',
      dts,
      pts,
      duration: state.frameDuration,
      keyframe,
      data,
    });
    state.auNals = [];
    state.auHasVcl = false;
    state.auIndex++;
  }

  private handleAudioPes(state: StreamState, payload: Uint8Array, pts: number): void {
    let off = 0;
    let frameIndex = 0;
    while (off + 7 <= payload.length) {
      const header = parseAdts(payload, off);
      if (!header || off + header.frameLength > payload.length) break;
      if (!this.tracks.has(2)) this.buildAudioTrack(header.sampleRate, header.channels, header.objectType);
      const frameTicks = Math.max(1, Math.round((1024 * TS_TIMESCALE) / header.sampleRate));
      this.sink.onSample({
        trackId: 2,
        kind: 'audio',
        dts: pts + frameIndex * frameTicks,
        pts: pts + frameIndex * frameTicks,
        duration: frameTicks,
        keyframe: true,
        data: payload.slice(off + header.headerLength, off + header.frameLength),
      });
      off += header.frameLength;
      frameIndex++;
    }
    if (off === 0 && payload.length > 0) {
      this.warnOnce('adts', 'could not find ADTS sync in audio PES');
    }
  }

  private buildAudioTrack(sampleRate: number, channels: number, objectType: number): void {
    const track: AudioTrack = {
      kind: 'audio',
      id: 2,
      codec: 'aac',
      timescale: TS_TIMESCALE,
      sampleRate,
      channels,
      codecPrivate: buildAudioSpecificConfig(objectType, sampleRate, channels),
    };
    this.tracks.set(2, track);
    this.sink.onTracks([...this.tracks.values()]);
  }

  private warnOnce(key: string, message: string): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.sink.onError?.(new Error(message));
  }
}
