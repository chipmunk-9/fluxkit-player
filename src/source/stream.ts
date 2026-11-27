/** Plain container-over-HTTP/WS source: FLV, WS-FLV, MP4, HTTP-FMP4. */
import type { Demuxer, MediaSourceLike, Protocol, SourceContext } from '../types';
import { FluxKitError } from '../types';
import type { ResolvedOptions } from '../config';
import { FlvDemuxer } from '../demux/flv';
import { Mp4Demuxer } from '../demux/mp4';
import { HttpStream } from '../io/http';
import { WsStream } from '../io/websocket';

export class StreamSource implements MediaSourceLike {
  readonly protocol: Protocol;
  private readonly demuxer: Demuxer;
  private readonly http = new HttpStream();
  private ws: WsStream | null = null;
  private _live: boolean;
  private readonly liveOverride?: boolean;

  constructor(
    protocol: Protocol,
    private readonly url: string,
    private readonly options: ResolvedOptions,
    private readonly ctx: SourceContext,
    live?: boolean,
  ) {
    this.protocol = protocol;
    this.liveOverride = live;
    this._live = live ?? (protocol === 'flv' || protocol === 'ws-flv');
    const sink = {
      onTracks: (tracks: Parameters<SourceContext['onTracks']>[0]) => ctx.onTracks(tracks),
      onSample: (sample: Parameters<SourceContext['onSample']>[0]) => ctx.onSample(sample),
      onError: (err: Error) => ctx.onError(err),
    };
    this.demuxer = protocol === 'mp4' || protocol === 'fmp4' ? new Mp4Demuxer(sink) : new FlvDemuxer(sink);
  }

  get live(): boolean {
    return this._live;
  }

  get duration(): number | undefined {
    if (this.demuxer instanceof FlvDemuxer) return this.demuxer.duration;
    if (this.demuxer instanceof Mp4Demuxer) return this.demuxer.duration;
    return undefined;
  }

  async start(): Promise<void> {
    if (this.protocol === 'ws-flv') {
      const ws = new WsStream();
      this.ws = ws;
      await ws.start(
        this.url,
        {
          onData: (chunk) => {
            this.ctx.onBytes?.(chunk.byteLength);
            this.demuxer.push(chunk);
          },
          onEnd: () => this.ctx.onEnd(),
          onError: (err) => this.ctx.onError(err),
        },
        { timeout: this.options.timeout },
      );
      return;
    }

    await this.http.start(
      this.url,
      {
        onData: (chunk) => {
          this.ctx.onBytes?.(chunk.byteLength);
          this.demuxer.push(chunk);
        },
        onEnd: () => {
          this.demuxer.flush();
          this.ctx.onEnd();
        },
        onError: (err) => this.ctx.onError(err),
        onResponse: (meta) => {
          this.sniff(meta.contentType);
          // A finite Content-Length means a file, not an endless live stream.
          if (
            this.liveOverride === undefined &&
            meta.contentLength !== null &&
            meta.contentLength > 0 &&
            this._live
          ) {
            this._live = false;
            this.ctx.onLive?.(false);
          }
        },
      },
      {
        headers: this.options.headers,
        timeout: this.options.timeout,
        retry: this.options.retry,
      },
    );
  }

  /** Content-Type can contradict the file extension; fix it before parsing. */
  private sniff(contentType: string | null): void {
    const type = (contentType ?? '').toLowerCase();
    const switchTo = (protocol: Protocol) => {
      this.http.stop();
      this.ctx.onError(
        new FluxKitError('SWITCH_PROTOCOL', `server returned ${type}, switching to ${protocol}`, {
          protocol,
        }),
      );
    };
    if (type.includes('mpegurl') || type.includes('m3u8')) {
      if (this.protocol !== 'hls') switchTo('hls');
      return;
    }
    if (type.includes('x-flv') || type.includes('flv')) {
      if (this.protocol !== 'flv' && this.protocol !== 'ws-flv') switchTo('flv');
      return;
    }
    if (type.includes('mp4') || type.includes('iso.segment')) {
      if (this.protocol !== 'mp4' && this.protocol !== 'fmp4') switchTo('mp4');
    }
  }

  pause(): void {
    this.http.pause();
  }

  resume(): void {
    this.http.resume();
  }

  stop(): void {
    this.http.stop();
    this.ws?.stop();
    this.ws = null;
  }
}
