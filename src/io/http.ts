/** HTTP byte-stream loading with retry and abort support. */
import { FluxKitError } from '../types';

export interface StreamSink {
  onData(chunk: Uint8Array): void;
  onEnd(): void;
  onError(err: Error): void;
  onResponse?(meta: {
    status: number;
    contentType: string | null;
    contentLength: number | null;
    url: string;
  }): void;
}

export interface HttpOptions {
  headers?: Record<string, string>;
  timeout?: number;
  retry?: { maxRetries: number; delay: number; maxDelay: number };
}

export class HttpStream {
  private controller: AbortController | null = null;
  private paused = false;
  private resumeWaiters: Array<() => void> = [];

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
    const waiters = this.resumeWaiters;
    this.resumeWaiters = [];
    for (const resume of waiters) resume();
  }

  private waitIfPaused(): Promise<void> | void {
    if (!this.paused) return;
    return new Promise<void>((resolve) => this.resumeWaiters.push(resolve));
  }

  async start(url: string, sink: StreamSink, options: HttpOptions = {}): Promise<void> {
    const controller = new AbortController();
    this.controller = controller;
    const retry = options.retry ?? { maxRetries: 3, delay: 500, maxDelay: 5000 };
    const headers = { ...(options.headers ?? {}) };

    let watchdog: ReturnType<typeof setTimeout> | null = null;
    let timedOut = false;
    const disarm = () => {
      if (watchdog !== null) {
        clearTimeout(watchdog);
        watchdog = null;
      }
    };
    const arm = () => {
      if (!options.timeout || controller.signal.aborted) return;
      disarm();
      watchdog = setTimeout(() => {
        // Backpressure pauses are intentional and can last much longer than a
        // read timeout; do not abort a paused stream.
        if (this.paused) {
          arm();
          return;
        }
        timedOut = true;
        controller.abort();
      }, options.timeout);
    };

    let attempt = 0;
    let received = 0;

    try {
      while (!controller.signal.aborted) {
        try {
          arm();
          const res = await fetch(url, {
            method: 'GET',
            headers,
            signal: controller.signal,
            cache: 'no-store',
            credentials: 'omit',
            mode: 'cors',
          });
          arm();

          sink.onResponse?.({
            status: res.status,
            contentType: res.headers.get('content-type'),
            contentLength: res.headers.get('content-length')
              ? Number(res.headers.get('content-length'))
              : null,
            url: res.url || url,
          });

          if (!res.ok) {
            // Surface a JSON error from media servers (ZLMediaKit, nginx, ...)
            // instead of a bare "HTTP 404".
            let detail = '';
            try {
              const text = await res.text();
              if (text) {
                try {
                  const parsed = JSON.parse(text) as Record<string, unknown>;
                  const message = parsed.message ?? parsed.msg ?? parsed.error;
                  if (typeof message === 'string') detail = message;
                } catch {
                  detail = text.slice(0, 200).replace(/\s+/g, ' ').trim();
                }
              }
            } catch {
              // ignore body read errors
            }
            throw new FluxKitError(
              'HTTP_STATUS',
              `HTTP ${res.status}${detail ? `: ${detail}` : ` ${res.statusText}`}`.trim(),
              { status: res.status },
            );
          }
          if (!res.body) throw new Error('response has no body (streaming not supported)');

          const reader = res.body.getReader();
          for (;;) {
            if (this.paused) {
              disarm();
              await this.waitIfPaused();
            }
            arm();
            const { done, value } = await reader.read();
            if (done) break;
            arm();
            if (value && value.byteLength > 0) {
              received += value.byteLength;
              sink.onData(value);
            }
          }
          disarm();
          if (!controller.signal.aborted) sink.onEnd();
          return;
        } catch (err) {
          disarm();
          if (controller.signal.aborted && !timedOut) return;

          if (timedOut) {
            sink.onError(new FluxKitError('HTTP_TIMEOUT', `no data for ${options.timeout} ms: ${url}`, err));
            return;
          }

          // Client errors (404/403/...) are not transient; surface them at once.
          if (err instanceof FluxKitError && err.code === 'HTTP_STATUS') {
            const status = (err.detail as { status?: number } | undefined)?.status ?? 0;
            if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
              sink.onError(err);
              return;
            }
          }

          // Retry only if we never got data: reconnecting mid-stream would
          // duplicate bytes the demuxer has already consumed.
          if (received > 0 || attempt >= retry.maxRetries) {
            sink.onError(err instanceof Error ? err : new Error(String(err)));
            return;
          }
          attempt++;
          const delay = Math.min(retry.delay * Math.pow(2, attempt - 1), retry.maxDelay);
          await new Promise((r) => setTimeout(r, delay));
        }
      }
    } finally {
      disarm();
    }
  }

  stop(): void {
    this.controller?.abort();
    this.controller = null;
    this.resume();
  }
}

function timeoutError(url: string, timeout: number, detail: unknown): FluxKitError {
  return new FluxKitError('HTTP_TIMEOUT', `request timed out after ${timeout} ms: ${url}`, detail);
}

export async function fetchText(url: string, options: HttpOptions = {}): Promise<string> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = options.timeout
    ? setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, options.timeout)
    : null;
  try {
    const res = await fetch(url, {
      headers: options.headers,
      signal: controller.signal,
      cache: 'no-store',
      credentials: 'omit',
      mode: 'cors',
    });
    if (!res.ok)
      throw new FluxKitError('HTTP_STATUS', `HTTP ${res.status} for ${url}`, { status: res.status });
    return await res.text();
  } catch (err) {
    if (timedOut) throw timeoutError(url, options.timeout!, err);
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function fetchBytes(url: string, options: HttpOptions = {}): Promise<Uint8Array> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = options.timeout
    ? setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, options.timeout)
    : null;
  try {
    const res = await fetch(url, {
      headers: options.headers,
      signal: controller.signal,
      cache: 'no-store',
      credentials: 'omit',
      mode: 'cors',
    });
    if (!res.ok)
      throw new FluxKitError('HTTP_STATUS', `HTTP ${res.status} for ${url}`, { status: res.status });
    return new Uint8Array(await res.arrayBuffer());
  } catch (err) {
    if (timedOut) throw timeoutError(url, options.timeout!, err);
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
