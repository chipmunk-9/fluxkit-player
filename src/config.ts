import type { FluxKitOptions, LogLevel } from './types';

export interface ResolvedOptions extends Required<
  Omit<
    FluxKitOptions,
    'logger' | 'hls' | 'webcodecs' | 'headers' | 'retry' | 'softDecode' | 'controls' | 'live'
  >
> {
  /** undefined = auto-detect from Content-Length / HLS ENDLIST. */
  live?: boolean;
  controls: {
    enabled: boolean;
    autoHide: number;
    screenshot: boolean;
    record: boolean;
    fullscreen: boolean;
    downloadName: string;
  };
  logger?: FluxKitOptions['logger'];
  headers: Record<string, string>;
  retry: { maxRetries: number; delay: number; maxDelay: number };
  hls: {
    mode: 'demux' | 'native';
    maxBandwidth?: number;
    liveReloadFactor: number;
    abr: boolean;
    abrLowBuffer: number;
    abrHighBuffer: number;
  };
  webcodecs: { fit: 'contain' | 'cover' | 'fill'; audioBuffer: number };
  softDecode: {
    enabled: boolean;
    maxDecodeAhead: number;
    dropLateFrames: boolean;
    loaders?: {
      avc?: () => Promise<unknown>;
      openh264?: () => Promise<unknown>;
      hevc?: () => Promise<unknown>;
    };
    worker?: string | (() => Worker);
    modules?: { avc?: string; openh264?: string; hevc?: string };
  };
}

export const DEFAULTS = {
  decoder: 'auto' as const,
  protocol: 'native' as const,
  autoplay: true,
  previewFirstFrame: false,
  muted: true,
  loop: false,
  volume: 1,
  logLevel: 'warn' as LogLevel,
  allowNativeFallback: true,
  hardwareAcceleration: 'prefer-hardware' as const,
  segmentDuration: 500,
  liveBufferTarget: 1.5,
  catchUp: true,
  timeout: 10_000,
};

export function resolveOptions(options: FluxKitOptions = {}): ResolvedOptions {
  const retry = {
    maxRetries: options.retry?.maxRetries ?? 3,
    delay: options.retry?.delay ?? 1000,
    maxDelay: options.retry?.maxDelay ?? 8000,
  };
  return {
    decoder: options.decoder ?? DEFAULTS.decoder,
    protocol: options.protocol ?? 'auto',
    autoReconnect: options.autoReconnect ?? true,
    live: options.live,
    autoplay: options.autoplay ?? DEFAULTS.autoplay,
    previewFirstFrame: options.previewFirstFrame ?? DEFAULTS.previewFirstFrame,
    muted: options.muted ?? DEFAULTS.muted,
    loop: options.loop ?? DEFAULTS.loop,
    volume: options.volume ?? DEFAULTS.volume,
    logLevel: options.logLevel ?? DEFAULTS.logLevel,
    logger: options.logger,
    allowNativeFallback: options.allowNativeFallback ?? DEFAULTS.allowNativeFallback,
    hardwareAcceleration: options.hardwareAcceleration ?? DEFAULTS.hardwareAcceleration,
    segmentDuration: options.segmentDuration ?? DEFAULTS.segmentDuration,
    liveBufferTarget: options.liveBufferTarget ?? DEFAULTS.liveBufferTarget,
    catchUp: options.catchUp ?? DEFAULTS.catchUp,
    timeout: options.timeout ?? DEFAULTS.timeout,
    headers: options.headers ?? {},
    retry,
    hls: {
      mode: options.hls?.mode ?? 'demux',
      maxBandwidth: options.hls?.maxBandwidth,
      liveReloadFactor: options.hls?.liveReloadFactor ?? 1.5,
      abr: options.hls?.abr ?? true,
      abrLowBuffer: options.hls?.abrLowBuffer ?? 2,
      abrHighBuffer: options.hls?.abrHighBuffer ?? 8,
    },
    webcodecs: {
      fit: options.webcodecs?.fit ?? 'contain',
      audioBuffer: options.webcodecs?.audioBuffer ?? 0.15,
    },
    controls: {
      enabled: typeof options.controls === 'object' ? true : !!options.controls,
      autoHide: (typeof options.controls === 'object' ? options.controls.autoHide : undefined) ?? 2500,
      screenshot: (typeof options.controls === 'object' ? options.controls.screenshot : undefined) ?? true,
      record: (typeof options.controls === 'object' ? options.controls.record : undefined) ?? true,
      fullscreen: (typeof options.controls === 'object' ? options.controls.fullscreen : undefined) ?? true,
      downloadName:
        (typeof options.controls === 'object' ? options.controls.downloadName : undefined) ?? 'fluxkit',
    },
    softDecode: {
      enabled: options.softDecode?.enabled ?? true,
      maxDecodeAhead: options.softDecode?.maxDecodeAhead ?? 4,
      dropLateFrames: options.softDecode?.dropLateFrames ?? true,
      loaders: options.softDecode?.loaders,
      worker: options.softDecode?.worker,
      modules: options.softDecode?.modules,
    },
  };
}

/** Map a URL to the container/transport we should use. */
export function detectProtocol(url: string): import('./types').Protocol {
  const lower = url.toLowerCase();
  if (lower.startsWith('ws://') || lower.startsWith('wss://')) return 'ws-flv';
  if (lower.includes('.m3u8')) return 'hls';
  if (lower.includes('.mpd')) return 'native';
  if (lower.includes('.fmp4') || lower.includes('.m4s')) return 'fmp4';
  if (lower.includes('.flv')) return 'flv';
  if (lower.includes('.mp4') || lower.includes('.m4v') || lower.includes('.mov')) return 'mp4';
  // Fall back to HTTP-FLV for bare stream paths like /live/stream1 — FLV is
  // by far the most common low-latency HTTP streaming container in the wild.
  return 'flv';
}
