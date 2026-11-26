/** HTTP byte-stream loading with retry and abort support. */

export interface StreamSink {
  onData(chunk: Uint8Array): void;
  onEnd(): void;
  onError(err: Error): void;
  onResponse?(meta: { status: number; contentType: string | null; contentLength: number | null; url: string }): void;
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

    let attempt = 0;
    let received = 0;

    while (!controller.signal.aborted) {
      try {
        const res = await fetch(url, {
          method: 'GET',
          headers,
          signal: controller.signal,
          cache: 'no-store',
          credentials: 'omit',
          mode: 'cors',
        });

        sink.onResponse?.({
          status: res.status,
          contentType: res.headers.get('content-type'),
          contentLength: res.headers.get('content-length') ? Number(res.headers.get('content-length')) : null,
          url: res.url || url,
        });

        if (!res.ok) {
          throw new Error(`HTTP ${res.status} ${res.statusText}`.trim());
        }
        if (!res.body) throw new Error('response has no body (streaming not supported)');

        const reader = res.body.getReader();
        for (;;) {
          await this.waitIfPaused();
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            received += value.byteLength;
            sink.onData(value);
          }
        }
        if (!controller.signal.aborted) sink.onEnd();
        return;
      } catch (err) {
        if (controller.signal.aborted) return;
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
  }

  stop(): void {
    this.controller?.abort();
    this.controller = null;
    this.resume();
  }
}

export async function fetchText(url: string, options: HttpOptions = {}): Promise<string> {
  const controller = new AbortController();
  const timer = options.timeout ? setTimeout(() => controller.abort(), options.timeout) : null;
  try {
    const res = await fetch(url, {
      headers: options.headers,
      signal: controller.signal,
      cache: 'no-store',
      credentials: 'omit',
      mode: 'cors',
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return await res.text();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function fetchBytes(url: string, options: HttpOptions = {}): Promise<Uint8Array> {
  const controller = new AbortController();
  const timer = options.timeout ? setTimeout(() => controller.abort(), options.timeout) : null;
  try {
    const res = await fetch(url, {
      headers: options.headers,
      signal: controller.signal,
      cache: 'no-store',
      credentials: 'omit',
      mode: 'cors',
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return new Uint8Array(await res.arrayBuffer());
  } finally {
    if (timer) clearTimeout(timer);
  }
}
