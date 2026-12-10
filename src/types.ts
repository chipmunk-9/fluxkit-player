/**
 * FluxKit — public types.
 */

/** Container / transport that FluxKit knows how to read. */
export type Protocol = 'flv' | 'ws-flv' | 'mp4' | 'fmp4' | 'hls' | 'native';

/** How compressed frames are turned into pictures. */
export type DecoderMode = 'auto' | 'mse' | 'webcodecs' | 'software' | 'native';

export type LogLevel = 'silent' | 'error' | 'warn' | 'info' | 'debug';

export interface VideoTrack {
  kind: 'video';
  /** MP4 track id (1-based). */
  id: number;
  codec: 'avc' | 'hevc';
  /** Ticks per second for this track's dts/pts. */
  timescale: number;
  width: number;
  height: number;
  fps?: number;
  /** avcC / hvcC decoder configuration record. */
  codecPrivate: Uint8Array;
  profile?: number;
  level?: number;
}

export interface AudioTrack {
  kind: 'audio';
  id: number;
  codec: 'aac' | 'mp3' | 'opus' | 'g711a' | 'g711u';
  timescale: number;
  sampleRate: number;
  channels: number;
  /** AudioSpecificConfig for AAC. */
  codecPrivate?: Uint8Array;
}

export type Track = VideoTrack | AudioTrack;

/**
 * One coded access unit.
 *
 * Video `data` is always in AVCC form (4-byte big-endian NAL length prefixes),
 * regardless of the container it came from.
 */
export interface Sample {
  trackId: number;
  kind: 'video' | 'audio';
  dts: number;
  pts: number;
  duration: number;
  keyframe: boolean;
  data: Uint8Array;
}

export interface DemuxerSink {
  onTracks(tracks: Track[]): void;
  onSample(sample: Sample): void;
  onError?(err: Error): void;
}

export interface Demuxer {
  readonly format: string;
  /** Feed bytes. `position` is the absolute byte offset of `chunk[0]` when known. */
  push(chunk: Uint8Array, position?: number): void;
  /** Signal end of input; flush any buffered access units. */
  flush(): void;
  reset(): void;
}

export interface SourceContext {
  onTracks(tracks: Track[]): void;
  onSample(sample: Sample): void;
  onEnd(): void;
  onError(err: Error): void;
  /** A recoverable issue (segment timeout, decoder reset, skipped data). */
  onWarning?(message: string): void;
  /** The source discovered that the stream is live or VOD. */
  onLive?(live: boolean): void;
  /** Timestamps jump here (HLS `EXT-X-DISCONTINUITY`); rebase the timeline. */
  onDiscontinuity?(): void;
  /** Active renderer mode, used to decide whether in-place ABR is safe. */
  getRendererMode?(): string;
  /** The source switched variants; useful for UI/diagnostics. */
  onVariantChange?(bandwidth: number): void;
  /** Seconds of media already buffered ahead of the playhead (used to pace HLS). */
  getBufferAhead?: () => number;
  getCurrentTime?: () => number;
  /** Bytes received, for the stats overlay. */
  onBytes?: (bytes: number) => void;
}

export interface MediaSourceLike {
  readonly protocol: Protocol;
  start(): Promise<void>;
  stop(): void;
  seek?(ms: number): Promise<void>;
  /** Stop reading from the network (backpressure); optional. */
  pause?(): void;
  resume?(): void;
  /** Select a variant by bandwidth, or 'auto' to re-enable ABR. */
  setQuality?(bandwidth: number | 'auto'): void;
  /** Active variant bandwidth, when the source exposes one. */
  readonly variantBandwidth?: number;
  readonly live: boolean;
  readonly duration?: number;
}

export interface RendererStats {
  decodedVideoFrames: number;
  droppedVideoFrames: number;
  decodedAudioFrames: number;
  /** Peak absolute sample of the last ~1s, 0..1 (Web Audio paths only). */
  audioPeak: number;
  /** AudioContext state: 'running' | 'suspended' | 'closed' | 'none'. */
  audioState: string;
  /** Effective Web Audio gain, 0..1. */
  audioVolume: number;
  /** Where audio is decoded: MSE SourceBuffer, Web Audio, or none. */
  audioPath: 'mse' | 'webaudio' | 'none';
}

export interface Renderer {
  readonly mode: 'mse' | 'webcodecs' | 'software' | 'native';
  attach(tracks: Track[]): Promise<void>;
  /** `samples` are sorted by dts and share a timeline. */
  write(track: Track, samples: Sample[]): void;
  flush(): void;
  reset(): void;
  destroy(): void;
  endOfStream?(): void;
  resumeAudio?(): Promise<void> | void;
  setVolume?(volume: number): void;
  setPaused?(paused: boolean): void;
  setPlaybackRate?(rate: number): void;
  /** Video stream for MediaRecorder (canvas or <video>). */
  captureStream?(): MediaStream | null;
  /** Separate Web Audio stream (G.711 side channel / WebCodecs). */
  captureAudioStream?(): MediaStream | null;
  readonly stats: RendererStats;
}

export interface PlayerStats {
  /** Bytes received from the network since load(). */
  bytesReceived: number;
  /** Instantaneous bitrate in bits/second (1s window). */
  kbps: number;
  /** Protocol in use. */
  protocol: Protocol;
  /** 'mse' | 'webcodecs' | 'native'. */
  decoder: string;
  /** Whether the active video decoder prefers hardware acceleration. */
  hardwareAcceleration: 'preferred' | 'software' | 'unknown';
  videoCodec?: string;
  audioCodec?: string;
  width?: number;
  height?: number;
  /** Frames per second currently being rendered. */
  fps: number;
  decodedVideoFrames: number;
  droppedVideoFrames: number;
  decodedAudioFrames: number;
  /** Peak audio sample in the last second (0..1). 0 = silence. */
  audioPeak: number;
  audioState: string;
  audioVolume: number;
  audioPath: 'mse' | 'webaudio' | 'none';
  /** Software decode is running in a Worker. */
  decodeWorker: boolean;
  /** Seconds of media buffered ahead of the playhead. */
  bufferAhead: number;
  /** Live latency estimate in seconds (buffer end - currentTime). */
  latency: number;
  /** Active HLS variant bandwidth in bits/second (0 when not applicable). */
  variantBandwidth: number;
  live: boolean;
  droppedAudioFrames: number;
}

export class FluxKitError extends Error {
  readonly code: string;
  readonly detail?: unknown;

  constructor(code: string, message: string, detail?: unknown) {
    super(message);
    this.name = 'FluxKitError';
    this.code = code;
    this.detail = detail;
  }
}

export interface AudioTrackInfo {
  id: string;
  label: string;
  language?: string;
  default: boolean;
  active: boolean;
}

export interface SubtitleTrackInfo {
  id: string;
  label: string;
  language?: string;
  default: boolean;
  active: boolean;
  /** Resolved media playlist URI (present for HLS subtitle renditions). */
  uri?: string;
}

export interface PlayerEvents {
  /** Tracks discovered and renderer attached. Playback can start. */
  ready: { tracks: Track[]; protocol: Protocol; decoder: string };
  /** A load/seek/reconnect is in progress. */
  loading: { loading: boolean; url?: string };
  /** First frames rendered. */
  loaded: { width: number; height: number };
  metadata: { width: number; height: number; duration?: number; live: boolean };
  stats: PlayerStats;
  /** A live stream dropped and a reconnect is scheduled. */
  reconnecting: { attempt: number; max: number; delay: number };
  /** The stream is back after a reconnect. */
  reconnected: void;
  /** HLS ABR / manual quality switch finished. */
  qualitychange: { bandwidth: number };
  audiochange: { id: string | null };
  subtitlechange: { id: string | null };
  error: FluxKitError | Error;
  ended: void;
  seeked: { time: number };
  play: void;
  pause: void;
  log: { level: string; message: string };
}

export interface LoggerLike {
  (level: 'error' | 'warn' | 'info' | 'debug', message: string, ...args: unknown[]): void;
}

export interface RetryOptions {
  /** Max reconnect attempts, 0 disables reconnecting. */
  maxRetries: number;
  /** Base delay in ms, doubled on each attempt. */
  delay: number;
  maxDelay: number;
}

export interface FluxKitOptions {
  /** Force a decoder. Default 'auto'. */
  decoder?: DecoderMode;
  /** Force a protocol instead of sniffing the URL. */
  protocol?: Protocol | 'auto';
  /**
   * Built-in overlay control bar (play/pause, stop, progress, volume,
   * screenshot, recording, fullscreen). Default false.
   */
  controls?:
    | boolean
    | {
        /** Auto-hide delay in ms. Default 2500. */
        autoHide?: number;
        screenshot?: boolean;
        record?: boolean;
        fullscreen?: boolean;
        /** Prefix for downloaded files. Default 'fluxkit'. */
        downloadName?: string;
      };
  /** Automatically reconnect live streams after a mid-stream drop. Default true. */
  autoReconnect?: boolean;
  /** Force live/VOD semantics. Default: auto (HTTP Content-Length / HLS ENDLIST). */
  live?: boolean;
  /** Autoplay after the first frames arrive. */
  autoplay?: boolean;
  /**
   * Decode and display the first frame, then remain paused. Useful for
   * preview/thumbnail players. Implies no autoplay for the initial load.
   */
  previewFirstFrame?: boolean;
  /** Start muted (required for most autoplay policies). */
  muted?: boolean;
  loop?: boolean;
  volume?: number;
  /** 'auto' lets FluxKit pick. */
  logLevel?: LogLevel;
  logger?: LoggerLike;
  /** Allow falling back to the browser's native player for MP4/HLS. */
  allowNativeFallback?: boolean;
  /** Prefer hardware decoding in WebCodecs. */
  hardwareAcceleration?: 'no-preference' | 'prefer-hardware' | 'prefer-software';
  /** Target fragment size handed to MSE, ms. Lower = lower latency. */
  segmentDuration?: number;
  /** Keep at most this many seconds buffered in MSE for live streams. */
  liveBufferTarget?: number;
  /** Speed up playback slightly when far behind a live edge. */
  catchUp?: boolean;
  /** Reconnect policy for network streams. */
  retry?: Partial<RetryOptions>;
  /** Timeout for connect/handshake, ms. */
  timeout?: number;
  /** Extra headers for HTTP requests (may be rejected by CORS preflight). */
  headers?: Record<string, string>;
  /** HLS specifics. */
  hls?: {
    /** 'demux' (default) builds fMP4 for MSE; 'native' uses <video src>. */
    mode?: 'demux' | 'native';
    /** Cap variant bitrate when the master playlist is used. */
    maxBandwidth?: number;
    /** Reload interval for live playlists, in target durations. */
    liveReloadFactor?: number;
    /** Automatic variant switching for multi-variant master playlists. */
    abr?: boolean;
    /** Switch down when fewer than this many seconds are buffered. Default 2. */
    abrLowBuffer?: number;
    /** Switch up when more than this many seconds are buffered. Default 8. */
    abrHighBuffer?: number;
  };
  /**
   * WASM software decoding, used when MSE and WebCodecs cannot decode the
   * stream (typically H.265 on browsers without a platform decoder).
   */
  softDecode?: {
    /** Default true; software is only tried after MSE and WebCodecs fail. */
    enabled?: boolean;
    /** Custom module loaders for the bundled WASM backends. */
    loaders?: {
      avc?: () => Promise<unknown>;
      openh264?: () => Promise<unknown>;
      hevc?: () => Promise<unknown>;
    };
    /**
     * Run decode + YUV→RGBA in a module Worker. Pass a worker URL or a factory
     * returning a Worker. The worker must call `installSoftWorker(self)`.
     */
    worker?: string | (() => Worker);
    /** WASM module URLs passed to the worker (module workers cannot get functions). */
    modules?: { avc?: string; openh264?: string; hevc?: string };
    /** Decoded frames kept ahead of the presentation clock. Default 4. */
    maxDecodeAhead?: number;
    /** Drop late frames when decoding cannot keep up. Default true. */
    dropLateFrames?: boolean;
  };
  /** WebCodecs specifics. */
  webcodecs?: {
    /** Canvas fit style. */
    fit?: 'contain' | 'cover' | 'fill';
    /** Audio jitter buffer in seconds. */
    audioBuffer?: number;
  };
}

export interface LoadOptions {
  /** Start position for VOD, ms. */
  startTime?: number;
  /** Do not autoplay this load. */
  autoplay?: boolean;
  /** Show the first frame without starting playback for this load. */
  previewFirstFrame?: boolean;
}
