/** HLS source: playlist parsing, segment loading, TS/fMP4 demuxing. */
import type { Demuxer, MediaSourceLike, SourceContext, Track } from '../types';
import { FluxKitError } from '../types';
import type { ResolvedOptions } from '../config';
import { fetchBytes, fetchText } from '../io/http';
import {
  parseMasterPlaylist,
  parseMediaPlaylist,
  parseMediaRenditions,
  selectVariant,
  type HlsByteRange,
  type HlsMediaPlaylist,
  type HlsSegment,
  type HlsVariant,
} from '../demux/hls';
import { TsDemuxer } from '../demux/ts';
import { Mp4Demuxer } from '../demux/mp4';
import { sleep } from '../utils/async';

interface HlsTrack {
  label: string;
  url: string;
  playlist: HlsMediaPlaylist;
  demuxer: Demuxer;
  index: number;
  ended: boolean;
  isAudio: boolean;
  currentMap?: string;
  currentMapByterange?: HlsByteRange;
  pendingDiscontinuity: boolean;
}

export class HlsSource implements MediaSourceLike {
  readonly protocol = 'hls' as const;

  private tracks: HlsTrack[] = [];
  private stopped = false;
  private _live = false;
  private mediaDuration = 0;
  private audioOnly = false;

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
    const masterText = await fetchText(this.url, {
      headers: this.options.headers,
      timeout: this.options.timeout,
    });

    let mainUrl = this.url;
    let variant: HlsVariant | null = null;
    let audioCandidates: string[] = [];

    if (masterText.includes('#EXT-X-STREAM-INF')) {
      const variants = parseMasterPlaylist(masterText, this.url);
      variant = selectVariant(variants, this.options.hls.maxBandwidth);
      if (!variant) throw new FluxKitError('HLS_NO_VARIANTS', 'master playlist has no playable variant');
      mainUrl = variant.uri;

      const renditions = parseMediaRenditions(masterText, this.url).filter(
        (r) => r.type === 'AUDIO' && r.uri,
      );
      if (variant.audioGroup) {
        const preferred = renditions.filter((r) => r.groupId === variant!.audioGroup);
        const others = renditions.filter((r) => r.groupId !== variant!.audioGroup);
        audioCandidates = [...preferred, ...others].map((r) => r.uri!);
      }
    } else if (masterText.includes('#EXT-X-MEDIA:')) {
      const renditions = parseMediaRenditions(masterText, this.url).filter(
        (r) => r.type === 'AUDIO' && r.uri,
      );
      audioCandidates = renditions.map((r) => r.uri!);
    }
    audioCandidates = [...new Set(audioCandidates)];

    const isAudioOnlyVariant =
      !!variant &&
      !variant.resolution &&
      /mp4a/i.test(variant.codecs ?? '') &&
      !/avc1|hvc1|hev1/i.test(variant.codecs ?? '');
    this.audioOnly = isAudioOnlyVariant;

    const main = await this.createTrack(mainUrl, 'main', false);
    this.tracks.push(main);

    // Separate audio rendition (common for fMP4 HLS). Prefer the variant's
    // group, but fall back to another AAC group when it is Dolby/unsupported.
    if (audioCandidates.length > 0 && !isAudioOnlyVariant) {
      let lastError: unknown = null;
      for (const candidate of audioCandidates) {
        try {
          const audio = await this.createTrack(candidate, 'audio', true);
          this.tracks.push(audio);
          lastError = null;
          break;
        } catch (err) {
          lastError = err;
        }
      }
      if (lastError) {
        this.ctx.onError(
          new FluxKitError('HLS_AUDIO_FAILED', 'no playable alternate audio rendition', lastError),
        );
      }
    }

    this._live = this.tracks.some((t) => !t.playlist.endList);
    this.ctx.onLive?.(this._live);
    this.mediaDuration = Math.max(
      0,
      ...this.tracks.map((t) => t.playlist.segments.reduce((sum, s) => sum + s.duration, 0)),
    );

    for (const track of this.tracks) void this.runLoop(track);
  }

  private async createTrack(url: string, label: string, isAudio: boolean): Promise<HlsTrack> {
    const text = await fetchText(url, { headers: this.options.headers, timeout: this.options.timeout });
    const playlist = parseMediaPlaylist(text, url);
    if (playlist.segments.length === 0)
      throw new FluxKitError('HLS_EMPTY', `HLS playlist ${url} has no segments`);

    const isFmp4 =
      !!playlist.map || playlist.segments.some((s) => /\.(m4s|mp4|cmfv|cmfa)$/i.test(safePathname(s.uri)));

    let announced = false;
    const sink = {
      onTracks: (tracks: Track[]) => {
        if (tracks.length > 0) announced = true;
        this.ctx.onTracks(isAudio ? tracks.map(relabelAudio) : tracks);
      },
      onSample: (sample: Parameters<SourceContext['onSample']>[0]) =>
        this.ctx.onSample(isAudio ? { ...sample, kind: 'audio' as const, trackId: 2 } : sample),
      onError: (err: Error) => {
        // While probing alternate audio renditions, unsupported codecs (ec-3)
        // are expected; only surface real failures.
        if (isAudio && err instanceof FluxKitError && err.code === 'UNSUPPORTED_AUDIO') return;
        this.ctx.onError(err);
      },
    };
    const demuxer: Demuxer = isFmp4 ? new Mp4Demuxer(sink) : new TsDemuxer(sink);

    if (isFmp4 && playlist.map) {
      const headers = { ...this.options.headers };
      if (playlist.mapByterange) {
        const { offset, length } = playlist.mapByterange;
        headers.Range = `bytes=${offset}-${offset + length - 1}`;
      }
      const init = await fetchBytes(playlist.map, { headers, timeout: this.options.timeout });
      demuxer.push(init);
      if (!announced) {
        throw new FluxKitError(
          'HLS_UNSUPPORTED_TRACK',
          `the init segment of ${url} contains no supported track`,
        );
      }
    }

    let index = 0;
    if (this.startMs > 0) {
      let elapsed = 0;
      while (index < playlist.segments.length - 1 && elapsed * 1000 < this.startMs) {
        elapsed += playlist.segments[index].duration;
        index++;
      }
    }

    return {
      label,
      url,
      playlist,
      demuxer,
      index,
      ended: false,
      isAudio,
      currentMap: playlist.map,
      currentMapByterange: playlist.mapByterange,
      pendingDiscontinuity: false,
    };
  }

  private async runLoop(track: HlsTrack): Promise<void> {
    try {
      while (!this.stopped) {
        if (track.index >= track.playlist.segments.length) {
          if (track.playlist.endList) break;
          await sleep(Math.max(300, track.playlist.targetDuration * 500));
          await this.reload(track);
          continue;
        }

        const segment = track.playlist.segments[track.index++];
        if (segment.key && segment.key.method !== 'NONE') {
          throw new FluxKitError('HLS_ENCRYPTED', 'AES-128 encrypted HLS is not supported yet');
        }
        if (segment.discontinuity) {
          // Finish the previous GOP, then tell the timeline that the next
          // sample starts a new timestamp epoch.
          track.demuxer.flush();
          this.ctx.onDiscontinuity?.();
        }
        await this.refreshMap(track, segment);

        const data = await this.fetchSegment(segment);
        if (this.stopped) return;
        this.ctx.onBytes?.(data.byteLength);
        track.demuxer.push(data);

        if (!track.playlist.endList) await this.paceLive();
        else await this.waitForDemand();
      }

      if (this.stopped) return;
      track.ended = true;
      track.demuxer.flush();
      if (this.tracks.every((t) => t.ended)) this.ctx.onEnd();
    } catch (err) {
      if (!this.stopped) this.ctx.onError(err instanceof Error ? err : new Error(String(err)));
    }
  }

  /** Fetch a new `EXT-X-MAP` init segment when it changes (fMP4 HLS). */
  private async refreshMap(track: HlsTrack, segment: HlsSegment): Promise<void> {
    const map = segment.map;
    if (!map) return;
    const range = segment.mapByterange;
    const current = track.currentMapByterange;
    if (
      map === track.currentMap &&
      (range?.offset ?? 0) === (current?.offset ?? 0) &&
      (range?.length ?? 0) === (current?.length ?? 0)
    ) {
      return;
    }

    const headers = { ...this.options.headers };
    if (range) headers.Range = `bytes=${range.offset}-${range.offset + range.length - 1}`;
    const init = await fetchBytes(map, { headers, timeout: this.options.timeout });
    if (this.stopped) return;
    this.ctx.onBytes?.(init.byteLength);
    track.demuxer.push(init);
    track.currentMap = map;
    track.currentMapByterange = range;
  }

  private async fetchSegment(segment: HlsSegment): Promise<Uint8Array> {
    const headers = { ...this.options.headers };
    if (segment.byterange) {
      headers.Range = `bytes=${segment.byterange.offset}-${segment.byterange.offset + segment.byterange.length - 1}`;
    }
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await fetchBytes(segment.uri, { headers, timeout: this.options.timeout });
      } catch (err) {
        lastError = err;
        if (attempt < 2) await sleep(300 * (attempt + 1));
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private async reload(track: HlsTrack): Promise<void> {
    // A flaky playlist fetch must not kill a live stream; retry and keep the
    // previous playlist when all attempts fail.
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const text = await fetchText(track.url, {
          headers: this.options.headers,
          timeout: this.options.timeout,
        });
        const fresh = parseMediaPlaylist(text, track.url);
        const known = new Set(track.playlist.segments.map((s) => s.sequence));
        const added = fresh.segments.filter((s) => !known.has(s.sequence));

        // Some encoders only bump EXT-X-DISCONTINUITY-SEQUENCE across a
        // discontinuity. Rebase at the first segment that becomes visible
        // after the change so the timeline does not jump or stall.
        if (fresh.discontinuitySequence !== track.playlist.discontinuitySequence) {
          track.pendingDiscontinuity = true;
        }
        if (track.pendingDiscontinuity && added.length > 0) {
          added[0].discontinuity = true;
          track.pendingDiscontinuity = false;
        }

        track.playlist.endList = fresh.endList;
        track.playlist.targetDuration = fresh.targetDuration || track.playlist.targetDuration;
        track.playlist.discontinuitySequence = fresh.discontinuitySequence;
        track.playlist.segments.push(...added);
        this._live = this.tracks.some((t) => !t.playlist.endList);
        this.ctx.onLive?.(this._live);
        return;
      } catch {
        if (attempt < 2) await sleep(300 * (attempt + 1));
      }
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

  /** True when the chosen variant carries no video (audio-only radio stream). */
  get isAudioOnly(): boolean {
    return this.audioOnly;
  }

  stop(): void {
    this.stopped = true;
  }
}

function relabelAudio(track: Track): Track {
  return track.kind === 'audio' ? { ...track, id: 2 } : track;
}

function safePathname(uri: string): string {
  try {
    return new URL(uri).pathname;
  } catch {
    return uri;
  }
}
