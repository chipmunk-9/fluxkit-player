/** HLS source: playlist parsing, segment loading, TS/fMP4 demuxing. */
import type { Demuxer, MediaSourceLike, SourceContext } from '../types';
import { FluxKitError } from '../types';
import type { ResolvedOptions } from '../config';
import { fetchBytes, fetchText } from '../io/http';
import { parseMasterPlaylist, parseMediaPlaylist, selectVariant, type HlsMediaPlaylist, type HlsSegment } from '../demux/hls';
import { TsDemuxer } from '../demux/ts';
import { Mp4Demuxer } from '../demux/mp4';
import { sleep } from '../utils/async';

export class HlsSource implements MediaSourceLike {
  readonly protocol = 'hls' as const;

  private demuxer: Demuxer | null = null;
  private playlist: HlsMediaPlaylist | null = null;
  private mediaUrl = '';
  private nextSequence = 0;
  private stopped = false;
  private _live = false;
  private mediaDuration = 0;

  constructor(
    private readonly url: string,
    private readonly options: ResolvedOptions,
    private readonly ctx: SourceContext,
    private readonly startMs = 0,
  ) {}

  get duration(): number {
    return this.mediaDuration;
  }

  get live(): boolean {
    return this._live;
  }

  async start(): Promise<void> {
    const text = await fetchText(this.url, {
      headers: this.options.headers,
      timeout: this.options.timeout,
    });

    let playlistUrl = this.url;
    let playlistText = text;
    if (playlistText.includes('#EXT-X-STREAM-INF')) {
      const variants = parseMasterPlaylist(playlistText, this.url);
      const chosen = selectVariant(variants, this.options.hls.maxBandwidth);
      if (!chosen) throw new FluxKitError('HLS_NO_VARIANTS', 'master playlist has no playable variant');
      playlistUrl = chosen.uri;
      playlistText = await fetchText(playlistUrl, { headers: this.options.headers, timeout: this.options.timeout });
    }
    this.mediaUrl = playlistUrl;

    const playlist = parseMediaPlaylist(playlistText, playlistUrl);
    if (playlist.segments.length === 0) throw new FluxKitError('HLS_EMPTY', 'HLS playlist has no segments');
    this.playlist = playlist;
    this._live = !playlist.endList;
    this.mediaDuration = playlist.segments.reduce((sum, s) => sum + s.duration, 0);

    const isFmp4 =
      !!playlist.map ||
      playlist.segments.some((s) => /\.(m4s|mp4|cmfv|cmfa)$/i.test(safePathname(s.uri)));

    const sink = {
      onTracks: (tracks: Parameters<SourceContext['onTracks']>[0]) => this.ctx.onTracks(tracks),
      onSample: (sample: Parameters<SourceContext['onSample']>[0]) => this.ctx.onSample(sample),
      onError: (err: Error) => this.ctx.onError(err),
    };
    this.demuxer = isFmp4 ? new Mp4Demuxer(sink) : new TsDemuxer(sink);

    if (isFmp4 && playlist.map) {
      const init = await fetchBytes(playlist.map, { headers: this.options.headers, timeout: this.options.timeout });
      this.demuxer.push(init);
    }

    let index = 0;
    if (this.startMs > 0) {
      let elapsed = 0;
      while (index < playlist.segments.length - 1 && elapsed * 1000 < this.startMs) {
        elapsed += playlist.segments[index].duration;
        index++;
      }
    }
    this.nextSequence = playlist.segments[index]?.sequence ?? playlist.mediaSequence;

    void this.loop(index);
  }

  private async loop(index: number): Promise<void> {
    try {
      while (!this.stopped) {
        const playlist = this.playlist;
        if (!playlist) return;

        if (index >= playlist.segments.length) {
          if (playlist.endList) break;
          await sleep(Math.max(300, playlist.targetDuration * 500));
          await this.reload();
          continue;
        }

        const segment = playlist.segments[index++];
        this.nextSequence = segment.sequence + 1;

        if (segment.key && segment.key.method !== 'NONE') {
          throw new FluxKitError('HLS_ENCRYPTED', 'AES-128 encrypted HLS is not supported yet');
        }
        if (segment.discontinuity) this.demuxer?.flush();

        const data = await this.fetchSegment(segment);
        if (this.stopped) return;
        this.ctx.onBytes?.(data.byteLength);
        this.demuxer?.push(data);

        if (!this._live) await this.waitForDemand();
        else await this.paceLive();
      }

      if (this.stopped) return;
      this.demuxer?.flush();
      this.ctx.onEnd();
    } catch (err) {
      if (!this.stopped) this.ctx.onError(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private async fetchSegment(segment: HlsSegment): Promise<Uint8Array> {
    const headers = { ...this.options.headers };
    if (segment.byterange) {
      headers.Range = `bytes=${segment.byterange.offset}-${segment.byterange.offset + segment.byterange.length - 1}`;
    }
    return fetchBytes(segment.uri, { headers, timeout: this.options.timeout });
  }

  private async reload(): Promise<void> {
    const text = await fetchText(this.mediaUrl, { headers: this.options.headers, timeout: this.options.timeout });
    const fresh = parseMediaPlaylist(text, this.mediaUrl);
    if (!this.playlist) return;
    this.playlist.endList = fresh.endList;
    this.playlist.targetDuration = fresh.targetDuration || this.playlist.targetDuration;
    this._live = !fresh.endList;
    for (const segment of fresh.segments) {
      if (segment.sequence >= this.nextSequence) this.playlist.segments.push(segment);
    }
  }

  /** VOD: don't read the whole file into memory ahead of playback. */
  private async waitForDemand(): Promise<void> {
    for (;;) {
      if (this.stopped) return;
      const ahead = this.ctx.getBufferAhead?.() ?? 0;
      if (ahead < 30) return;
      await sleep(250);
    }
  }

  private async paceLive(): Promise<void> {
    const ahead = this.ctx.getBufferAhead?.() ?? 0;
    const target = Math.max(2, this.options.liveBufferTarget * 3);
    if (ahead > target) await sleep(250);
  }

  stop(): void {
    this.stopped = true;
  }
}

function safePathname(uri: string): string {
  try {
    return new URL(uri).pathname;
  } catch {
    return uri;
  }
}
