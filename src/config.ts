import type { FluxKitOptions, LogLevel } from './types';

export interface ResolvedOptions extends Required<Omit<FluxKitOptions, 'logger' | 'transport' | 'hls' | 'webcodecs' | 'headers' | 'retry'>> {
  logger?: FluxKitOptions['logger'];
  headers: Record<string, string>;
  retry: { maxRetries: number; delay: number; maxDelay: number };
  transport: { rtspGateway?: string; rtmpGateway?: string };
  hls: { mode: 'demux' | 'native'; maxBandwidth?: number; liveReloadFactor: number };
  webcodecs: { fit: 'contain' | 'cover' | 'fill'; audioBuffer: number };
}

export const DEFAULTS = {
  decoder: 'auto' as const,
  protocol: 'native' as const,
  autoplay: true,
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
    autoplay: options.autoplay ?? DEFAULTS.autoplay,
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
    transport: options.transport ?? {},
    hls: {
      mode: options.hls?.mode ?? 'demux',
      maxBandwidth: options.hls?.maxBandwidth,
      liveReloadFactor: options.hls?.liveReloadFactor ?? 1.5,
    },
    webcodecs: {
      fit: options.webcodecs?.fit ?? 'contain',
      audioBuffer: options.webcodecs?.audioBuffer ?? 0.15,
    },
  };
}

/** Map a URL to the container/transport we should use. */
export function detectProtocol(url: string): import('./types').Protocol {
  const lower = url.toLowerCase();
  if (lower.startsWith('rtsp://')) return 'rtsp';
  if (lower.startsWith('rtmp://') || lower.startsWith('rtmps://')) return 'rtmp';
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
