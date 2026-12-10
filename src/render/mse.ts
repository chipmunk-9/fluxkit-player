/**
 * MSE renderer: builds fMP4 fragments and appends them to SourceBuffers.
 * The browser's media pipeline performs hardware decoding.
 */
import type { Renderer, RendererStats, Sample, Track } from '../types';
import { FluxKitError } from '../types';
import { Fmp4Muxer, mimeTypeCandidatesFor, mimeTypeFor } from '../remux/fmp4';
import { AudioOutput } from './audio';

interface QueueItem {
  data: Uint8Array;
  terminal?: boolean;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a === b) return true;
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sameTrackConfig(a: Track, b: Track): boolean {
  if (a.kind !== b.kind || a.codec !== b.codec || a.timescale !== b.timescale) return false;
  if (!!a.codecPrivate !== !!b.codecPrivate) return false;
  if (a.codecPrivate && b.codecPrivate && !sameBytes(a.codecPrivate, b.codecPrivate)) return false;
  if (a.kind === 'video' && b.kind === 'video') {
    return (
      a.width === b.width &&
      a.height === b.height &&
      (a.profile ?? 0) === (b.profile ?? 0) &&
      (a.level ?? 0) === (b.level ?? 0)
    );
  }
  if (a.kind === 'audio' && b.kind === 'audio') {
    return a.sampleRate === b.sampleRate && a.channels === b.channels;
  }
  return false;
}

function sameCodecFamily(a: Track, b: Track): boolean {
  return a.kind === b.kind && a.codec === b.codec;
}

export interface MseOptions {
  live: boolean;
  liveBufferTarget: number;
  onError?: (err: Error) => void;
}

export class MseRenderer implements Renderer {
  readonly mode = 'mse' as const;

  private mediaSource: MediaSource | null = null;
  private objectUrl: string | null = null;
  private sourceOpen = false;
  private readonly buffers = new Map<number, SourceBuffer>();
  private readonly queues = new Map<number, QueueItem[]>();
  private readonly muxers = new Map<number, Fmp4Muxer>();
  private readonly mimeTypes = new Map<number, string>();
  private readonly attached = new Set<number>();
  private readonly trackList = new Map<number, Track>();
  private readonly fallbackTracks = new Set<number>();
  private fallbackAudio: AudioOutput | null = null;
  private hasMseAudio = false;
  private endPending = false;
  private destroyed = false;

  constructor(
    private readonly video: HTMLVideoElement,
    private readonly options: MseOptions,
  ) {}

  get stats(): RendererStats {
    const quality = (
      this.video as HTMLVideoElement & {
        getVideoPlaybackQuality?: () => { totalVideoFrames: number; droppedVideoFrames: number };
      }
    ).getVideoPlaybackQuality?.();
    return {
      decodedVideoFrames: quality?.totalVideoFrames ?? 0,
      droppedVideoFrames: quality?.droppedVideoFrames ?? 0,
      decodedAudioFrames: this.fallbackAudio?.decodedFrames ?? 0,
      audioPeak: this.fallbackAudio?.peak ?? 0,
      audioState: this.fallbackAudio?.state ?? 'none',
      audioVolume: this.fallbackAudio?.volumeLevel ?? (this.video.muted ? 0 : this.video.volume),
      audioPath: this.fallbackAudio ? 'webaudio' : this.hasMseAudio ? 'mse' : 'none',
    };
  }

  async attach(tracks: Track[]): Promise<void> {
    const pending = tracks.filter((track) => {
      const existing = this.trackList.get(track.id);
      return !existing || !sameTrackConfig(existing, track);
    });
    if (pending.length === 0) return;

    const supported = (track: Track): boolean => {
      try {
        return mimeTypeCandidatesFor(track).some((mime) => MediaSource.isTypeSupported(mime));
      } catch {
        return false;
      }
    };

    if (pending.some(supported) && !this.mediaSource) await this.initMediaSource();

    for (const track of pending) {
      const previous = this.trackList.get(track.id);
      if (previous) {
        this.reconfigure(track, previous);
        continue;
      }
      this.attached.add(track.id);
      this.trackList.set(track.id, track);

      if (!supported(track)) {
        // e.g. G.711: MSE cannot mux it, play it through Web Audio instead.
        if (track.kind !== 'audio') {
          throw new FluxKitError(
            'MSE_UNSUPPORTED_CODEC',
            `MediaSource does not support ${mimeTypeFor(track)}`,
          );
        }
        this.ensureFallbackAudio().configure(track);
        this.fallbackTracks.add(track.id);
        continue;
      }
      this.addTrack(track);
    }
  }

  /** Swap the muxer/init segment for an existing SourceBuffer (HLS ABR). */
  private reconfigure(track: Track, previous: Track): void {
    if (this.fallbackTracks.has(track.id)) {
      this.trackList.set(track.id, track);
      if (track.kind === 'audio') this.ensureFallbackAudio().configure(track);
      return;
    }
    if (!sameCodecFamily(previous, track)) {
      this.options.onError?.(
        new FluxKitError(
          'MSE_TRACK_CHANGE',
          `cannot switch from ${previous.codec} to ${track.codec} in the same MSE buffer`,
        ),
      );
      return;
    }
    this.trackList.set(track.id, track);
    const sb = this.buffers.get(track.id);
    if (!sb) {
      this.addTrack(track);
      return;
    }
    const mime = this.pickMime(track);
    const currentMime = this.mimeTypes.get(track.id);
    if (currentMime !== mime && typeof sb.changeType === 'function') {
      try {
        sb.changeType(mime);
        this.mimeTypes.set(track.id, mime);
      } catch {
        // Some browsers reject profile/level-only changes; the new init still
        // carries the decoder configuration, so keep appending.
      }
    }
    const muxer = new Fmp4Muxer(track);
    this.muxers.set(track.id, muxer);
    this.enqueue(track.id, muxer.initSegment());
  }

  private ensureFallbackAudio(): AudioOutput {
    if (!this.fallbackAudio) {
      this.fallbackAudio = new AudioOutput({
        volume: this.video.muted ? 0 : this.video.volume,
        onError: this.options.onError,
      });
      // Keep the Web Audio side channel aligned with the MSE video element.
      this.fallbackAudio.setClockSource(() =>
        Number.isFinite(this.video.currentTime) ? this.video.currentTime : 0,
      );
    }
    return this.fallbackAudio;
  }

  private async initMediaSource(): Promise<void> {
    if (typeof MediaSource === 'undefined') {
      throw new FluxKitError('MSE_UNAVAILABLE', 'MediaSource is not available in this browser');
    }
    this.mediaSource = new MediaSource();
    this.objectUrl = URL.createObjectURL(this.mediaSource);
    this.video.src = this.objectUrl;

    await new Promise<void>((resolve, reject) => {
      const ms = this.mediaSource!;
      const timeout = setTimeout(
        () => reject(new FluxKitError('MSE_TIMEOUT', 'MediaSource did not open')),
        10_000,
      );
      ms.addEventListener(
        'sourceopen',
        () => {
          clearTimeout(timeout);
          this.sourceOpen = true;
          resolve();
        },
        { once: true },
      );
      if (ms.readyState === 'open') {
        clearTimeout(timeout);
        this.sourceOpen = true;
        resolve();
      }
    });
  }

  private pickMime(track: Track): string {
    for (const mime of mimeTypeCandidatesFor(track)) {
      try {
        if (MediaSource.isTypeSupported(mime)) return mime;
      } catch {
        // try the next candidate
      }
    }
    return mimeTypeFor(track);
  }

  private addTrack(track: Track): void {
    const ms = this.mediaSource!;
    const mime = this.pickMime(track);
    if (!MediaSource.isTypeSupported(mime)) {
      throw new FluxKitError(
        'MSE_UNSUPPORTED_CODEC',
        `MediaSource does not support ${mime}. Try decoder: 'webcodecs'.`,
      );
    }
    if (track.kind === 'audio') this.hasMseAudio = true;
    const sb = ms.addSourceBuffer(mime);
    sb.mode = 'segments';
    this.buffers.set(track.id, sb);
    this.mimeTypes.set(track.id, mime);
    this.queues.set(track.id, []);

    const muxer = new Fmp4Muxer(track);
    this.muxers.set(track.id, muxer);

    sb.addEventListener('updateend', () => this.pump(track.id));
    sb.addEventListener('error', () => {
      this.options.onError?.(
        new FluxKitError('MSE_APPEND_ERROR', `SourceBuffer error for track ${track.id}`),
      );
    });

    this.enqueue(track.id, muxer.initSegment());
  }

  write(track: Track, samples: Sample[]): void {
    if (samples.length === 0 || this.destroyed) return;
    if (this.fallbackTracks.has(track.id)) {
      this.fallbackAudio?.write(samples);
      return;
    }
    const muxer = this.muxers.get(track.id);
    if (!muxer) return;
    const segment = muxer.fragment(samples);
    if (segment.length === 0) return;
    this.enqueue(track.id, segment);
  }

  private enqueue(trackId: number, data: Uint8Array): void {
    const queue = this.queues.get(trackId);
    if (!queue) return;
    queue.push({ data });
    this.pump(trackId);
  }

  private pump(trackId: number): void {
    const sb = this.buffers.get(trackId);
    const queue = this.queues.get(trackId);
    if (!sb || !queue || !this.sourceOpen || this.destroyed) return;
    if (sb.updating) return;

    const item = queue.shift();
    if (!item) {
      if (
        this.endPending &&
        queue.length === 0 &&
        this.nothingBuffering() &&
        this.mediaSource?.readyState === 'open'
      ) {
        try {
          this.mediaSource.endOfStream();
        } catch {
          // already ended
        }
        this.endPending = false;
      }
      return;
    }

    try {
      sb.appendBuffer(item.data as unknown as BufferSource);
    } catch (err) {
      if (err instanceof DOMException && (err.name === 'QuotaExceededError' || err.code === 22)) {
        this.trimBuffer(trackId);
        queue.unshift(item);
      } else {
        this.options.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    }
  }

  private nothingBuffering(): boolean {
    for (const sb of this.buffers.values()) if (sb.updating) return false;
    for (const q of this.queues.values()) if (q.length > 0) return false;
    return true;
  }

  /** Drop media far behind the playhead so long VODs don't hit the quota. */
  trimOld(keepBehindSeconds = 60): void {
    const cut = this.video.currentTime - keepBehindSeconds;
    if (cut <= 10) return;
    for (const sb of this.buffers.values()) {
      if (sb.updating) continue;
      try {
        if (sb.buffered.length > 0 && sb.buffered.start(0) < cut) sb.remove(0, cut);
      } catch {
        // ignore
      }
    }
  }

  private trimBuffer(trackId: number): void {
    const sb = this.buffers.get(trackId);
    if (!sb || sb.updating) return;
    const keep = this.options.live ? 20 : 120;
    const cut = Math.max(0, this.video.currentTime - keep);
    if (cut <= 0) return;
    try {
      if (sb.buffered.length > 0 && sb.buffered.start(0) < cut) {
        sb.remove(0, cut);
      }
    } catch {
      // ignore
    }
  }

  endOfStream(): void {
    this.endPending = true;
    for (const id of this.buffers.keys()) this.pump(id);
  }

  flush(): void {
    // Each write already produces a complete fragment.
  }

  reset(): void {
    for (const q of this.queues.values()) q.length = 0;
    for (const muxer of this.muxers.values()) muxer.reset();
    this.fallbackAudio?.reset();
    this.endPending = false;
  }

  setVolume(volume: number): void {
    const clamped = Math.min(1, Math.max(0, volume));
    this.video.volume = clamped;
    this.fallbackAudio?.setVolume(this.video.muted ? 0 : clamped);
  }

  resumeAudio(): Promise<void> | void {
    return this.fallbackAudio?.resume();
  }

  setPaused(paused: boolean): void {
    this.fallbackAudio?.setPaused(paused);
  }

  setPlaybackRate(rate: number): void {
    this.fallbackAudio?.setRate(rate);
  }

  destroy(): void {
    this.destroyed = true;
    for (const sb of this.buffers.values()) {
      try {
        if (this.mediaSource?.readyState === 'open' && !sb.updating) {
          this.mediaSource.removeSourceBuffer(sb);
        }
      } catch {
        // ignore
      }
    }
    this.fallbackAudio?.destroy();
    this.fallbackAudio = null;
    this.fallbackTracks.clear();
    this.buffers.clear();
    this.queues.clear();
    this.muxers.clear();
    this.attached.clear();
    if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
    this.objectUrl = null;
    this.mediaSource = null;
    this.sourceOpen = false;
    try {
      this.video.removeAttribute('src');
      this.video.load();
    } catch {
      // ignore
    }
  }

  /** Seconds buffered ahead of the playhead. */
  captureStream(): MediaStream | null {
    const video = this.video as HTMLVideoElement & {
      captureStream?: () => MediaStream;
      mozCaptureStream?: () => MediaStream;
    };
    if (typeof video.captureStream === 'function') return video.captureStream();
    if (typeof video.mozCaptureStream === 'function') return video.mozCaptureStream();
    return null;
  }

  captureAudioStream(): MediaStream | null {
    return this.fallbackAudio?.captureStream() ?? null;
  }

  get bufferAhead(): number {
    try {
      const b = this.video.buffered;
      if (b.length === 0) return 0;
      for (let i = 0; i < b.length; i++) {
        if (b.start(i) <= this.video.currentTime && b.end(i) >= this.video.currentTime) {
          return b.end(i) - this.video.currentTime;
        }
      }
      return Math.max(0, b.end(b.length - 1) - this.video.currentTime);
    } catch {
      return 0;
    }
  }
}
