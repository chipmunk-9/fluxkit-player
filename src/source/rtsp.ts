/** RTSP source: SDP negotiation, RTP depacketization, AVCC sample output. */
import type { AudioTrack, MediaSourceLike, Sample, SourceContext, Track, VideoTrack } from '../types';
import { FluxKitError } from '../types';
import type { ResolvedOptions } from '../config';
import { RtspClient } from '../protocol/rtsp';
import { parseSdp, resolveControl, base64ToBytes, hexToBytes, type SdpMedia } from '../protocol/sdp';
import { parseRtp, H264Depacketizer, HevcDepacketizer, AacDepacketizer } from '../protocol/rtp';
import { parseAvcSps, buildAvcC, nalsToAvcc } from '../codec/h264';
import { parseHevcSps, buildHvcC } from '../codec/h265';
import { buildAudioSpecificConfig } from '../codec/aac';

interface DepacketizerEntry {
  kind: 'video' | 'audio';
  dep: H264Depacketizer | HevcDepacketizer | AacDepacketizer;
}

export class RtspSource implements MediaSourceLike {
  readonly protocol = 'rtsp' as const;
  readonly live = true;

  private readonly client = new RtspClient();
  private readonly tracks = new Map<number, Track>();
  private readonly entries = new Map<number, DepacketizerEntry>();
  private auNals: Uint8Array[] = [];
  private videoEncoding: 'avc' | 'hevc' = 'avc';
  private sps: Uint8Array | null = null;
  private pps: Uint8Array | null = null;
  private vps: Uint8Array | null = null;
  private stopped = false;

  constructor(
    private readonly url: string,
    private readonly options: ResolvedOptions,
    private readonly ctx: SourceContext,
  ) {}

  get duration(): number | undefined {
    return undefined;
  }

  async start(): Promise<void> {
    const gateway = this.options.transport.rtspGateway;
    if (!gateway) {
      throw new FluxKitError(
        'RTSP_GATEWAY_REQUIRED',
        'browsers cannot open raw TCP sockets. Provide transport.rtspGateway (a WebSocket bridge that forwards RTSP + interleaved RTP).',
      );
    }

    this.client.onRtp = (channel, payload) => this.onRtp(channel, payload);
    this.client.onError = (err) => this.ctx.onError(err);
    this.client.onClose = () => {
      if (!this.stopped) this.ctx.onEnd();
    };

    await this.client.connect(gateway, this.url, this.options.timeout);

    const baseUrl = sanitizeRtspUrl(this.url);
    const described = await this.client.request('DESCRIBE', baseUrl, { Accept: 'application/sdp' });
    const sdp = parseSdp(described.body);
    const base = described.headers['content-base'] || baseUrl;

    let channel = 0;
    for (const media of sdp.media) {
      const entry = media.type === 'video' ? this.createVideoEntry(media) : media.type === 'audio' ? this.createAudioEntry(media) : null;
      if (!entry) continue;
      const control = resolveControl(media.control, base);
      await this.client.request('SETUP', control, {
        Transport: `RTP/AVP/TCP;unicast;interleaved=${channel}-${channel + 1}`,
      });
      this.entries.set(channel, entry);
      channel += 2;
    }

    if (this.entries.size === 0) {
      throw new FluxKitError('RTSP_NO_TRACKS', 'SDP contains no supported audio or video track');
    }

    await this.client.request('PLAY', base, { Range: 'npt=0.000-' });
  }

  private createVideoEntry(media: SdpMedia): DepacketizerEntry | null {
    const payloadType = media.payloadTypes[0];
    const rtpmap = media.rtpmap[payloadType];
    const encoding = (rtpmap?.encoding ?? '').toUpperCase();
    const fmtp = media.fmtp[payloadType] ?? {};

    if (encoding === 'H264') {
      this.videoEncoding = 'avc';
      const sprop = fmtp['sprop-parameter-sets'];
      if (sprop) {
        const [spsB64, ppsB64] = sprop.split(',');
        if (spsB64) this.sps = base64ToBytes(spsB64);
        if (ppsB64) this.pps = base64ToBytes(ppsB64);
        if (this.sps && this.pps) this.buildAvcTrack();
      }
      return { kind: 'video', dep: new H264Depacketizer() };
    }

    if (encoding === 'H265' || encoding === 'HEVC') {
      this.videoEncoding = 'hevc';
      const combined = fmtp['sprop-parameter-sets'];
      if (combined) {
        const [vpsB64, spsB64, ppsB64] = combined.split(',');
        if (vpsB64) this.vps = base64ToBytes(vpsB64);
        if (spsB64) this.sps = base64ToBytes(spsB64);
        if (ppsB64) this.pps = base64ToBytes(ppsB64);
      }
      if (fmtp['sprop-vps']) this.vps = base64ToBytes(fmtp['sprop-vps']);
      if (fmtp['sprop-sps']) this.sps = base64ToBytes(fmtp['sprop-sps']);
      if (fmtp['sprop-pps']) this.pps = base64ToBytes(fmtp['sprop-pps']);
      if (this.vps && this.sps && this.pps) this.buildHevcTrack();
      return { kind: 'video', dep: new HevcDepacketizer() };
    }

    this.ctx.onError(new FluxKitError('RTSP_UNSUPPORTED_CODEC', `unsupported RTSP video codec: ${encoding || 'unknown'}`));
    return null;
  }

  private createAudioEntry(media: SdpMedia): DepacketizerEntry | null {
    const payloadType = media.payloadTypes[0];
    const rtpmap = media.rtpmap[payloadType];
    const encoding = (rtpmap?.encoding ?? '').toUpperCase();
    if (encoding !== 'AAC' && encoding !== 'MPEG4-GENERIC') {
      this.ctx.onError(new FluxKitError('RTSP_UNSUPPORTED_CODEC', `unsupported RTSP audio codec: ${encoding || 'unknown'}`));
      return null;
    }

    const fmtp = media.fmtp[payloadType] ?? {};
    const clockRate = rtpmap?.clockRate ?? 44100;
    const channels = rtpmap?.channels ?? 2;
    const asc = fmtp.config ? hexToBytes(fmtp.config) : buildAudioSpecificConfig(2, clockRate, channels);

    const track: AudioTrack = {
      kind: 'audio',
      id: 2,
      codec: 'aac',
      timescale: clockRate,
      sampleRate: clockRate,
      channels,
      codecPrivate: asc,
    };
    this.tracks.set(2, track);
    this.ctx.onTracks([...this.tracks.values()]);

    const sizeLength = Number(fmtp.sizelength ?? 13);
    return { kind: 'audio', dep: new AacDepacketizer(Number.isFinite(sizeLength) && sizeLength > 0 ? sizeLength : 13) };
  }

  private buildAvcTrack(): void {
    if (!this.sps || !this.pps) return;
    const info = parseAvcSps(this.sps);
    const track: VideoTrack = {
      kind: 'video',
      id: 1,
      codec: 'avc',
      timescale: 90000,
      width: info.width,
      height: info.height,
      fps: info.fps,
      codecPrivate: buildAvcC([this.sps], [this.pps], info),
      profile: info.profile,
      level: info.level,
    };
    this.tracks.set(1, track);
    this.ctx.onTracks([...this.tracks.values()]);
  }

  private buildHevcTrack(): void {
    if (!this.vps || !this.sps || !this.pps) return;
    const info = parseHevcSps(this.sps);
    const track: VideoTrack = {
      kind: 'video',
      id: 1,
      codec: 'hevc',
      timescale: 90000,
      width: info.width,
      height: info.height,
      codecPrivate: buildHvcC(info, this.vps, this.sps, this.pps),
      profile: info.profileIdc,
      level: info.levelIdc,
    };
    this.tracks.set(1, track);
    this.ctx.onTracks([...this.tracks.values()]);
  }

  private onRtp(channel: number, payload: Uint8Array): void {
    const entry = this.entries.get(channel);
    if (!entry) return;
    this.ctx.onBytes?.(payload.byteLength);
    const packet = parseRtp(payload);
    if (!packet) return;

    if (entry.kind === 'video') {
      const result = (entry.dep as H264Depacketizer | HevcDepacketizer).push(packet);
      if (result.nals && result.nals.length > 0) this.auNals.push(...result.nals);
      if (result.endOfFrame) this.emitVideo(packet.timestamp);
    } else {
      const result = (entry.dep as AacDepacketizer).push(packet);
      if (result.aus) {
        for (let i = 0; i < result.aus.length; i++) {
          this.emitAudio(result.aus[i], packet.timestamp + i * 1024);
        }
      }
    }
  }

  private emitVideo(timestamp: number): void {
    const nals = this.auNals;
    this.auNals = [];
    if (nals.length === 0) return;

    if (!this.tracks.has(1)) {
      this.scanParameterSets(nals);
      if (this.videoEncoding === 'avc') this.buildAvcTrack();
      else this.buildHevcTrack();
      if (!this.tracks.has(1)) return;
    }

    let keyframe = false;
    for (const nal of nals) {
      if (nal.length === 0) continue;
      const type = this.videoEncoding === 'avc' ? nal[0] & 0x1f : (nal[0] >> 1) & 0x3f;
      if (this.videoEncoding === 'avc' && type === 5) keyframe = true;
      if (this.videoEncoding === 'hevc' && type >= 16 && type <= 23) keyframe = true;
    }

    const sample: Sample = {
      trackId: 1,
      kind: 'video',
      dts: timestamp,
      pts: timestamp,
      duration: 0,
      keyframe,
      data: nalsToAvcc(nals),
    };
    this.ctx.onSample(sample);
  }

  private emitAudio(data: Uint8Array, timestamp: number): void {
    const track = this.tracks.get(2);
    if (!track) return;
    this.ctx.onSample({
      trackId: 2,
      kind: 'audio',
      dts: timestamp,
      pts: timestamp,
      duration: 1024,
      keyframe: true,
      data: data.slice(),
    });
  }

  private scanParameterSets(nals: Uint8Array[]): void {
    for (const nal of nals) {
      if (nal.length < 2) continue;
      if (this.videoEncoding === 'avc') {
        const type = nal[0] & 0x1f;
        if (type === 7) this.sps = nal;
        else if (type === 8) this.pps = nal;
      } else {
        const type = (nal[0] >> 1) & 0x3f;
        if (type === 32) this.vps = nal;
        else if (type === 33) this.sps = nal;
        else if (type === 34) this.pps = nal;
      }
    }
  }

  stop(): void {
    this.stopped = true;
    this.client.close();
  }
}


function sanitizeRtspUrl(input: string): string {
  try {
    const parsed = new URL(input.replace(/^rtsps?:\/\//i, 'http://'));
    return `rtsp://${parsed.host}${parsed.pathname}${parsed.search}`;
  } catch {
    return input;
  }
}
