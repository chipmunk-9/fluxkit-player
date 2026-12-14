/** HLS source: playlist parsing, segment loading, TS/fMP4 demuxing. */
import type {
  AudioTrackInfo,
  Demuxer,
  DemuxerSink,
  MediaSourceLike,
  SourceContext,
  SubtitleTrackInfo,
  Track,
} from '../types';
import { FluxKitError } from '../types';
import type { ResolvedOptions } from '../config';
import { fetchBytes, fetchText } from '../io/http';
import {
  parseMasterPlaylist,
  parseMediaPlaylist,
  parseMediaRenditions,
  selectVariant,
  type HlsByteRange,
  type HlsKey,
  type HlsMediaPlaylist,
  type HlsPart,
  type HlsSegment,
  type HlsVariant,
} from '../demux/hls';
import { TsDemuxer } from '../demux/ts';
import { Mp4Demuxer } from '../demux/mp4';
import { sleep } from '../utils/async';
import {
  decryptAes128,
  decryptAes256Gcm,
  importAes128Key,
  importAes256GcmKey,
  ivForSegment,
} from '../crypto/hls-aes';
import { chooseAbrVariant, videoCodecFamily } from './abr';

interface RenditionEntry {
  id: string;
  label: string;
  language?: string;
  default: boolean;
  uri: string;
  groupId: string;
}

interface HlsTrack {
  label: string;
  url: string;
  playlist: HlsMediaPlaylist;
  demuxer: Demuxer;
  index: number;
  /** Next LL-HLS part within the current segment. */
  partIndex: number;
  ended: boolean;
  isAudio: boolean;
  currentMap?: string;
  currentMapByterange?: HlsByteRange;
  pendingDiscontinuity: boolean;
  variant?: HlsVariant;
  isFmp4: boolean;
  /** Consecutive recoverable failures; reset after a successful segment. */
  recoveryFailures: number;
}

export class HlsSource implements MediaSourceLike {
  readonly protocol = 'hls' as const;

  private tracks: HlsTrack[] = [];
  private stopped = false;
  private _live = false;
  private mediaDuration = 0;
  private audioOnly = false;
  private audioRenditions: RenditionEntry[] = [];
  private subtitleRenditions: RenditionEntry[] = [];
  private activeAudioId: string | null = null;
  private readonly preferredAudioId?: string;
  private variants: HlsVariant[] = [];
  private manualBandwidth: number | null = null;
  private switchTarget: HlsVariant | null = null;
  private lastSwitchAt = 0;
  private throughputBps = 0;
  private readonly keyCache = new Map<string, Promise<CryptoKey>>();

  constructor(
    private readonly url: string,
    private readonly options: ResolvedOptions,
    private readonly ctx: SourceContext,
    private readonly startMs = 0,
    preferredAudioId?: string,
    private readonly preferredBandwidth?: number,
  ) {
    this.preferredAudioId = preferredAudioId;
  }

  get duration(): number {
    return this.mediaDuration;
  }

  get live(): boolean {
    return this._live;
  }

  get variantBandwidth(): number {
    return this.tracks.find((t) => !t.isAudio)?.variant?.bandwidth ?? 0;
  }

  get audioTracks(): AudioTrackInfo[] {
    return this.audioRenditions.map((rendition) => ({
      id: rendition.id,
      label: rendition.label,
      language: rendition.language,
      default: rendition.default,
      active: rendition.id === this.activeAudioId,
    }));
  }

  get subtitleTracks(): SubtitleTrackInfo[] {
    return this.subtitleRenditions.map((rendition) => ({
      id: rendition.id,
      label: rendition.label,
      language: rendition.language,
      default: rendition.default,
      active: false,
      uri: rendition.uri,
    }));
  }

  async start(): Promise<void> {
    const masterText = await fetchText(this.url, {
      headers: this.options.headers,
      timeout: this.options.timeout,
    });

    let mainUrl = this.url;
    let variant: HlsVariant | null = null;

    const renditions = parseMediaRenditions(masterText, this.url);
    this.audioRenditions = renditions
      .filter((rendition) => rendition.type === 'AUDIO' && rendition.uri)
      .map((rendition, index) => ({
        id: `audio-${index}`,
        label: rendition.name || rendition.language || `Audio ${index + 1}`,
        language: rendition.language,
        default: rendition.default || rendition.autoselect,
        uri: rendition.uri!,
        groupId: rendition.groupId,
      }));
    const subtitleTypes = new Set(['SUBTITLES', 'SUBTITLE']);
    this.subtitleRenditions = renditions
      .filter((rendition) => subtitleTypes.has(rendition.type) && rendition.uri)
      .map((rendition, index) => ({
        id: `subtitle-${index}`,
        label: rendition.name || rendition.language || `Subtitles ${index + 1}`,
        language: rendition.language,
        default: rendition.default,
        uri: rendition.uri!,
        groupId: rendition.groupId,
      }));

    if (masterText.includes('#EXT-X-STREAM-INF')) {
      const variants = parseMasterPlaylist(masterText, this.url);
      this.variants = variants;
      variant = selectVariant(variants, this.options.hls.maxBandwidth);
      if (!variant) throw new FluxKitError('HLS_NO_VARIANTS', 'master playlist has no playable variant');
      if (this.preferredBandwidth) {
        const cap = this.options.hls.maxBandwidth;
        const pool = variants
          .filter((entry) => entry.bandwidth > 0 && (!cap || entry.bandwidth <= cap))
          .sort((a, b) => a.bandwidth - b.bandwidth);
        const preferred = pool.filter((entry) => entry.bandwidth <= this.preferredBandwidth!).pop();
        variant = preferred ?? pool[0] ?? variant;
        this.manualBandwidth = this.preferredBandwidth;
      }
      mainUrl = variant.uri;
    }

    const preferredGroup = variant?.audioGroup;
    const audioCandidates = [...this.audioRenditions].sort((a, b) => {
      const score = (entry: RenditionEntry): number =>
        entry.id === this.preferredAudioId ? 0 : entry.groupId === preferredGroup ? 1 : 2;
      return score(a) - score(b) || (a.default ? -1 : 0) || (b.default ? 1 : 0);
    });

    const isAudioOnlyVariant =
      !!variant &&
      !variant.resolution &&
      /mp4a/i.test(variant.codecs ?? '') &&
      !/avc1|hvc1|hev1/i.test(variant.codecs ?? '');
    this.audioOnly = isAudioOnlyVariant;

    const main = await this.createTrack(mainUrl, 'main', false, variant ?? undefined);
    this.tracks.push(main);
    this.lastSwitchAt = performance.now();

    // Separate audio rendition (common for fMP4 HLS). Prefer the variant's
    // group, but fall back to another AAC group when it is Dolby/unsupported.
    if (audioCandidates.length > 0 && !isAudioOnlyVariant) {
      let lastError: unknown = null;
      for (const candidate of audioCandidates) {
        try {
          const audio = await this.createTrack(candidate.uri, 'audio', true);
          this.tracks.push(audio);
          this.activeAudioId = candidate.id;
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

  private createSink(isAudio: boolean, onAnnounce?: () => void): DemuxerSink {
    return {
      onTracks: (tracks: Track[]) => {
        if (tracks.length > 0) onAnnounce?.();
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
  }

  private createDemuxer(isFmp4: boolean, sink: DemuxerSink): Demuxer {
    return isFmp4 ? new Mp4Demuxer(sink) : new TsDemuxer(sink);
  }

  private async pushInit(demuxer: Demuxer, playlist: HlsMediaPlaylist): Promise<void> {
    if (!playlist.map) return;
    const headers = { ...this.options.headers };
    if (playlist.mapByterange) {
      const { offset, length } = playlist.mapByterange;
      headers.Range = `bytes=${offset}-${offset + length - 1}`;
    }
    const init = await fetchBytes(playlist.map, { headers, timeout: this.options.timeout });
    demuxer.push(init);
  }

  private async createTrack(
    url: string,
    label: string,
    isAudio: boolean,
    variant?: HlsVariant,
  ): Promise<HlsTrack> {
    const text = await fetchText(url, { headers: this.options.headers, timeout: this.options.timeout });
    const playlist = parseMediaPlaylist(text, url);
    if (playlist.segments.length === 0)
      throw new FluxKitError('HLS_EMPTY', `HLS playlist ${url} has no segments`);

    const isFmp4 =
      !!playlist.map || playlist.segments.some((s) => /\.(m4s|mp4|cmfv|cmfa)$/i.test(safePathname(s.uri)));

    let announced = false;
    const sink = this.createSink(isAudio, () => {
      announced = true;
    });
    const demuxer = this.createDemuxer(isFmp4, sink);

    if (isFmp4 && playlist.map) {
      await this.pushInit(demuxer, playlist);
      if (!announced) {
        throw new FluxKitError(
          'HLS_UNSUPPORTED_TRACK',
          `the init segment of ${url} contains no supported track`,
        );
      }
    }

    let index = 0;
    if (this.startMs > 0) {
      // Pick the segment that contains the target time, not the one after it.
      const target = this.startMs / 1000;
      let elapsed = 0;
      while (index < playlist.segments.length - 1 && elapsed + playlist.segments[index].duration <= target) {
        elapsed += playlist.segments[index].duration;
        index++;
      }
    } else if (!playlist.endList) {
      // Start at the live edge, not at the oldest segment in the window.
      index = Math.max(0, playlist.segments.length - 1);
    }

    return {
      label,
      url,
      playlist,
      demuxer,
      index,
      partIndex: 0,
      ended: false,
      isAudio,
      currentMap: playlist.map,
      currentMapByterange: playlist.mapByterange,
      pendingDiscontinuity: false,
      variant,
      isFmp4,
      recoveryFailures: 0,
    };
  }

  private async runLoop(track: HlsTrack): Promise<void> {
    track.recoveryFailures = 0;
    while (!this.stopped) {
      try {
        await this.runLoopOnce(track);
        return;
      } catch (err) {
        if (this.stopped) return;
        if (!isRecoverableHlsError(err)) {
          this.ctx.onError(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        track.recoveryFailures++;
        const failures = track.recoveryFailures;
        const message = err instanceof Error ? err.message : String(err);
        this.ctx.onWarning?.(`HLS ${track.label}: ${message}; recovering (${failures})`);
        if (this.ctx.getRendererMode?.() === 'mse' && failures <= 2) {
          // An MSE gap stalls the <video> element. Retry the same segment a
          // couple of times; after that skip it and let the player jump the
          // gap rather than surfacing an error.
          if (track.partIndex > 0) track.partIndex = Math.max(0, track.partIndex - 1);
          else track.index = Math.max(0, track.index - 1);
          await sleep(Math.min(1000 * failures, 8000));
          continue;
        }
        // Canvas/software: skip the failed segment, reset to the next
        // keyframe and keep the last rendered frame visible.
        this.recoverTrack(track);
        await sleep(Math.min(250 * failures, 2000));
      }
    }
  }

  private async runLoopOnce(track: HlsTrack): Promise<void> {
    while (!this.stopped) {
      if (!track.isAudio && this.switchTarget && track.partIndex === 0) {
        const target = this.switchTarget;
        this.switchTarget = null;
        await this.switchVariant(track, target);
      }

      if (track.index >= track.playlist.segments.length) {
        if (track.playlist.endList) break;
        await sleep(Math.max(300, track.playlist.targetDuration * 500));
        const last = track.playlist.segments[track.playlist.segments.length - 1];
        const msn = last ? last.sequence + 1 : track.playlist.mediaSequence;
        await this.reload(track, { msn, part: 0 });
        continue;
      }

      const segment = track.playlist.segments[track.index];
      this.assertKeySupported(segment.key);

      // LL-HLS: play parts of an in-progress segment as soon as they appear.
      // A completed segment is fetched whole unless we already started its
      // parts (then fetching it again would duplicate media).
      const useParts = !segment.complete || track.partIndex > 0;
      if (useParts) {
        if (track.partIndex < segment.parts.length) {
          if (track.partIndex === 0) {
            if (segment.discontinuity) {
              track.demuxer.flush();
              this.ctx.onDiscontinuity?.();
            }
            await this.refreshMap(track, segment);
          }
          const part = segment.parts[track.partIndex++];
          if (!part.gap) {
            const fetchStarted = performance.now();
            let data = await this.fetchPart(part);
            this.recordDownload(data.byteLength, performance.now() - fetchStarted);
            if (segment.key) data = await this.decrypt(data, segment.key, segment.sequence);
            if (this.stopped) return;
            this.ctx.onBytes?.(data.byteLength);
            track.demuxer.push(data);
            track.recoveryFailures = 0;
          }
          this.maybeAdapt(track);
          if (track.playlist.endList) await this.waitForDemand();
          else await this.paceLive();
          continue;
        }

        if (segment.complete) {
          track.index++;
          track.partIndex = 0;
          this.prunePlaylist(track);
          this.maybeAdapt(track);
          continue;
        }

        if (!track.playlist.canBlockReload) {
          await sleep(Math.max(200, track.playlist.partTarget * 250));
        }
        await this.reload(track, { msn: segment.sequence, part: track.partIndex });
        continue;
      }

      track.index++;
      track.partIndex = 0;
      this.prunePlaylist(track);
      if (segment.discontinuity) {
        // Finish the previous GOP, then tell the timeline that the next
        // sample starts a new timestamp epoch.
        track.demuxer.flush();
        this.ctx.onDiscontinuity?.();
      }
      await this.refreshMap(track, segment);

      const fetchStarted = performance.now();
      let data = await this.fetchSegment(segment);
      this.recordDownload(data.byteLength, performance.now() - fetchStarted);
      if (segment.key) data = await this.decrypt(data, segment.key, segment.sequence);
      if (this.stopped) return;
      this.ctx.onBytes?.(data.byteLength);
      track.demuxer.push(data);
      track.recoveryFailures = 0;
      this.maybeAdapt(track);

      if (!track.playlist.endList) await this.paceLive();
      else await this.waitForDemand();
    }

    if (this.stopped) return;
    track.ended = true;
    track.demuxer.flush();
    if (this.tracks.every((t) => t.ended)) this.ctx.onEnd();
  }

  private recoverTrack(track: HlsTrack): void {
    track.demuxer.flush();
    track.demuxer = this.createDemuxer(track.isFmp4, this.createSink(track.isAudio));
    track.currentMap = undefined;
    track.currentMapByterange = undefined;
    track.partIndex = 0;
    track.pendingDiscontinuity = false;
    this.ctx.onDiscontinuity?.();
  }

  /** Fetch a new `EXT-X-MAP` init segment when it changes (fMP4 HLS). */
  /** Keep only a small window of played segments so long live streams do not grow forever. */
  private prunePlaylist(track: HlsTrack): void {
    if (track.index <= 60) return;
    const drop = track.index - 30;
    if (drop <= 0) return;
    track.playlist.segments.splice(0, drop);
    track.index -= drop;
  }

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

  /** Select a variant manually, or resume automatic switching. */
  setQuality(bandwidth: number | 'auto'): void {
    if (bandwidth === 'auto') {
      this.manualBandwidth = null;
      this.switchTarget = null;
      return;
    }
    if (!Number.isFinite(bandwidth) || bandwidth <= 0) return;
    this.manualBandwidth = bandwidth;
    const main = this.tracks.find((track) => !track.isAudio);
    const pool = this.abrPool(main);
    if (pool.length === 0) return;
    let target = pool[0];
    for (const variant of pool) {
      if (variant.bandwidth <= bandwidth && variant.bandwidth >= target.bandwidth) target = variant;
    }
    if (main?.variant?.uri === target.uri) {
      this.switchTarget = null;
      return;
    }
    this.switchTarget = target;
  }

  private abrPool(track?: HlsTrack): HlsVariant[] {
    const cap = this.options.hls.maxBandwidth;
    const family = videoCodecFamily(track?.variant?.codecs);
    return this.variants
      .filter((variant) => variant.bandwidth > 0 && (!cap || variant.bandwidth <= cap))
      .filter((variant) => !family || !variant.codecs || videoCodecFamily(variant.codecs) === family)
      .sort((a, b) => a.bandwidth - b.bandwidth);
  }

  private recordDownload(bytes: number, elapsedMs: number): void {
    if (!(bytes > 0) || !(elapsedMs > 0)) return;
    const bps = (bytes * 8000) / elapsedMs;
    this.throughputBps = this.throughputBps > 0 ? this.throughputBps * 0.6 + bps * 0.4 : bps;
  }

  /** Automatic bitrate adaptation at segment boundaries. */
  private maybeAdapt(track: HlsTrack): void {
    if (track.isAudio || !this.options.hls.abr || this.manualBandwidth !== null) return;
    if (this.switchTarget || this.variants.length < 2) return;
    const mode = this.ctx.getRendererMode?.();
    if (mode && mode !== 'mse') return;

    const pool = this.abrPool(track);
    if (pool.length < 2 || !track.variant) return;

    const now = performance.now();
    if (now - this.lastSwitchAt < 6000) return;

    const lowBuffer = this._live
      ? Math.min(this.options.hls.abrLowBuffer, Math.max(1, this.options.liveBufferTarget))
      : this.options.hls.abrLowBuffer;
    const target = chooseAbrVariant({
      variants: pool,
      currentUri: track.variant.uri,
      buffer: this.ctx.getBufferAhead?.() ?? 0,
      throughput: this.throughputBps || track.variant.bandwidth,
      live: this._live,
      liveBufferTarget: this.options.liveBufferTarget,
      lowBuffer,
      highBuffer: this.options.hls.abrHighBuffer,
    });
    if (target) this.switchTarget = target;
  }

  /** Replace the main track's demuxer/playlist at the next media sequence. */
  private async switchVariant(track: HlsTrack, target: HlsVariant): Promise<void> {
    if (this.stopped || track.isAudio || track.variant?.uri === target.uri) return;
    const mode = this.ctx.getRendererMode?.();
    if (mode && mode !== 'mse') return;
    const currentFamily = videoCodecFamily(track.variant?.codecs);
    const targetFamily = videoCodecFamily(target.codecs);
    if (currentFamily && targetFamily && currentFamily !== targetFamily) return;

    try {
      const text = await fetchText(target.uri, {
        headers: this.options.headers,
        timeout: this.options.timeout,
      });
      const playlist = parseMediaPlaylist(text, target.uri);
      if (playlist.segments.length === 0) return;
      const isFmp4 =
        !!playlist.map ||
        playlist.segments.some((segment) => /\.(m4s|mp4|cmfv|cmfa)$/i.test(safePathname(segment.uri)));
      if (isFmp4 !== track.isFmp4) return;

      const current = track.playlist.segments[track.index];
      let nextSequence = current
        ? current.sequence
        : (track.playlist.segments[track.playlist.segments.length - 1]?.sequence ?? 0) + 1;
      if (current && !current.complete && track.partIndex > 0) nextSequence = current.sequence + 1;

      let index = playlist.segments.findIndex((segment) => segment.sequence >= nextSequence);
      if (index < 0) {
        // Nothing left to switch to (VOD near the end); keep the current variant.
        if (playlist.endList) return;
        index = Math.max(0, playlist.segments.length - 1);
      }
      const targetSegment = playlist.segments[index];
      const map = targetSegment?.map ?? playlist.map;
      const mapByterange = targetSegment?.mapByterange ?? playlist.mapByterange;

      // Emit the tail of the old variant before reconfiguring the renderer.
      track.demuxer.flush();

      let announced = false;
      const sink = this.createSink(false, () => {
        announced = true;
      });
      const demuxer = this.createDemuxer(isFmp4, sink);
      if (isFmp4 && map) {
        await this.pushInit(demuxer, { ...playlist, map, mapByterange });
        if (!announced) return;
      }

      track.url = target.uri;
      track.playlist = playlist;
      track.demuxer = demuxer;
      track.index = index;
      track.partIndex = 0;
      track.currentMap = map;
      track.currentMapByterange = mapByterange;
      track.pendingDiscontinuity = false;
      track.variant = target;
      track.isFmp4 = isFmp4;
      this.lastSwitchAt = performance.now();
      this._live = this.tracks.some((t) => !t.playlist.endList);
      this.ctx.onLive?.(this._live);
      this.ctx.onVariantChange?.(target.bandwidth);
    } catch {
      // A failed switch must not interrupt the current variant.
    }
  }

  private assertKeySupported(key?: HlsKey): void {
    if (!key || key.method === 'NONE') return;
    if (key.method !== 'AES-128' && key.method !== 'AES-256-GCM') {
      throw new FluxKitError(
        'HLS_ENCRYPTED',
        `unsupported HLS encryption method ${key.method} (AES-128 and AES-256-GCM are supported)`,
      );
    }
    if (key.keyformat && key.keyformat !== 'identity') {
      throw new FluxKitError(
        'HLS_ENCRYPTED',
        `unsupported HLS KEYFORMAT ${key.keyformat} (only identity is supported)`,
      );
    }
    if (!key.uri) {
      throw new FluxKitError('HLS_KEY_FAILED', 'AES-128 EXT-X-KEY is missing its URI');
    }
  }

  private async decrypt(data: Uint8Array, key: HlsKey, sequence: number): Promise<Uint8Array> {
    const cryptoKey = await this.getKey(key);
    if (key.method === 'AES-256-GCM') return decryptAes256Gcm(cryptoKey, data);
    return decryptAes128(cryptoKey, ivForSegment(key.iv, sequence), data);
  }

  private async getKey(key: HlsKey): Promise<CryptoKey> {
    const uri = key.uri;
    if (!uri) throw new FluxKitError('HLS_KEY_FAILED', 'HLS key URI is missing');
    const cacheKey = `${key.method}:${uri}`;
    const cached = this.keyCache.get(cacheKey);
    if (cached) return cached;

    const pending = (async () => {
      let lastError: unknown = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const raw = await fetchBytes(uri, {
            headers: this.options.headers,
            timeout: this.options.timeout,
          });
          return key.method === 'AES-256-GCM' ? await importAes256GcmKey(raw) : await importAes128Key(raw);
        } catch (err) {
          lastError = err;
          if (attempt < 2) await sleep(300 * (attempt + 1));
        }
      }
      throw lastError instanceof Error ? lastError : new Error(String(lastError));
    })();
    this.keyCache.set(cacheKey, pending);
    pending.catch(() => {
      if (this.keyCache.get(cacheKey) === pending) this.keyCache.delete(cacheKey);
    });
    return pending;
  }

  private async fetchSegment(segment: HlsSegment): Promise<Uint8Array> {
    return this.fetchUri(segment.uri, segment.byterange);
  }

  private async fetchPart(part: HlsPart): Promise<Uint8Array> {
    return this.fetchUri(part.uri, part.byterange);
  }

  private async fetchUri(uri: string, range?: HlsByteRange): Promise<Uint8Array> {
    const headers = { ...this.options.headers };
    if (range) headers.Range = `bytes=${range.offset}-${range.offset + range.length - 1}`;
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await fetchBytes(uri, { headers, timeout: this.options.timeout });
      } catch (err) {
        lastError = err;
        if (attempt < 2) await sleep(300 * (attempt + 1));
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private async reload(track: HlsTrack, wait?: { msn: number; part: number }): Promise<void> {
    // LL-HLS blocking reload: the server holds the request until the part or
    // segment is ready. Servers without support simply answer immediately.
    const blocking = !!wait && track.playlist.canBlockReload;
    const url = blocking ? this.blockingUrl(track.url, wait!) : track.url;

    // A flaky playlist fetch must not kill a live stream; retry and keep the
    // previous playlist when all attempts fail.
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const text = await fetchText(url, {
          headers: this.options.headers,
          timeout: this.options.timeout,
        });
        const fresh = parseMediaPlaylist(text, track.url);
        const { added, updated } = this.mergePlaylist(track, fresh);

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
        track.playlist.partTarget = fresh.partTarget || track.playlist.partTarget;
        track.playlist.partHoldBack = fresh.partHoldBack ?? track.playlist.partHoldBack;
        track.playlist.canBlockReload = fresh.canBlockReload;
        track.playlist.discontinuitySequence = fresh.discontinuitySequence;
        this._live = this.tracks.some((t) => !t.playlist.endList);
        this.ctx.onLive?.(this._live);
        if (blocking && added.length === 0 && updated === 0) await sleep(150);
        return;
      } catch {
        if (attempt < 2) await sleep(300 * (attempt + 1));
      }
    }
  }

  private blockingUrl(url: string, wait: { msn: number; part: number }): string {
    try {
      const parsed = new URL(url);
      parsed.searchParams.set('_HLS_msn', String(wait.msn));
      parsed.searchParams.set('_HLS_part', String(Math.max(0, wait.part)));
      return parsed.href;
    } catch {
      return url;
    }
  }

  /** Merge a fresh playlist into the live window, updating in-progress parts. */
  private mergePlaylist(track: HlsTrack, fresh: HlsMediaPlaylist): { added: HlsSegment[]; updated: number } {
    const bySequence = new Map(track.playlist.segments.map((s) => [s.sequence, s]));
    const added: HlsSegment[] = [];
    let updated = 0;
    for (const segment of fresh.segments) {
      const existing = bySequence.get(segment.sequence);
      if (!existing) {
        track.playlist.segments.push(segment);
        bySequence.set(segment.sequence, segment);
        added.push(segment);
        continue;
      }
      if (existing.parts.length !== segment.parts.length || existing.complete !== segment.complete) {
        updated++;
      }
      existing.parts = segment.parts;
      existing.complete = segment.complete;
      if (segment.uri) existing.uri = segment.uri;
      if (segment.duration > 0) existing.duration = segment.duration;
      if (segment.map) {
        existing.map = segment.map;
        existing.mapByterange = segment.mapByterange;
      }
      existing.key = segment.key;
      existing.byterange = segment.byterange;
      existing.discontinuity = existing.discontinuity || segment.discontinuity;
    }
    return { added, updated };
  }

  /** VOD: don't read the whole file into memory ahead of playback. */
  private async waitForDemand(): Promise<void> {
    for (;;) {
      if (this.stopped || this.switchTarget) return;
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

export function isRecoverableHlsError(err: unknown): boolean {
  if (err instanceof FluxKitError) {
    if (
      err.code === 'HLS_ENCRYPTED' ||
      err.code === 'HLS_KEY_INVALID' ||
      err.code === 'HLS_DECRYPT_UNSUPPORTED' ||
      err.code === 'HLS_UNSUPPORTED_TRACK' ||
      err.code === 'HLS_NO_VARIANTS' ||
      err.code === 'HLS_EMPTY'
    ) {
      return false;
    }
    return (
      err.code === 'HTTP_TIMEOUT' ||
      err.code === 'HTTP_STATUS' ||
      err.code === 'HLS_KEY_FAILED' ||
      err.code === 'HLS_DECRYPT_FAILED'
    );
  }
  if (err instanceof DOMException) {
    return err.name === 'AbortError' || err.name === 'NetworkError';
  }
  if (err instanceof TypeError) {
    return /fetch|network|load failed|failed to fetch/i.test(err.message);
  }
  return false;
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
