/** RTMP source over a WebSocket bridge, reusing the FLV tag decoder. */
import type { MediaSourceLike, SourceContext } from '../types';
import { FluxKitError } from '../types';
import type { ResolvedOptions } from '../config';
import { RtmpClient } from '../protocol/rtmp';
import { FlvDemuxer } from '../demux/flv';

export class RtmpSource implements MediaSourceLike {
  readonly protocol = 'rtmp' as const;
  readonly live = true;

  private readonly client = new RtmpClient();
  private readonly demuxer: FlvDemuxer;
  private stopped = false;

  constructor(
    private readonly url: string,
    private readonly options: ResolvedOptions,
    private readonly ctx: SourceContext,
  ) {
    this.demuxer = new FlvDemuxer({
      onTracks: (tracks) => ctx.onTracks(tracks),
      onSample: (sample) => ctx.onSample(sample),
      onError: (err) => ctx.onError(err),
    });
  }

  get duration(): number | undefined {
    return undefined;
  }

  async start(): Promise<void> {
    const gateway = this.options.transport.rtmpGateway;
    if (!gateway) {
      throw new FluxKitError(
        'RTMP_GATEWAY_REQUIRED',
        'browsers cannot open TCP sockets. Provide transport.rtmpGateway (a WebSocket bridge to the RTMP server).',
      );
    }

    this.client.onMedia = (type, timestamp, data) => {
      this.ctx.onBytes?.(data.byteLength);
      this.demuxer.pushTag(type, timestamp, data);
    };
    this.client.onError = (err) => this.ctx.onError(err);
    this.client.onClose = () => {
      if (!this.stopped) this.ctx.onEnd();
    };

    await this.client.connect(gateway, this.url, this.options.timeout);
  }

  stop(): void {
    this.stopped = true;
    this.client.close();
  }
}
