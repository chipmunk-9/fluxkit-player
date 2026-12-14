import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchBytes, fetchText, HttpStream } from '../src/io/http';

function abortableFetch(): typeof fetch {
  return vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(new DOMException('signal is aborted without reason', 'AbortError'));
      });
    });
  }) as unknown as typeof fetch;
}

describe('HTTP helpers', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reports a request timeout instead of a bare AbortError', async () => {
    vi.stubGlobal('fetch', abortableFetch());
    await expect(fetchText('https://camera.test/playlist.m3u8', { timeout: 10 })).rejects.toMatchObject({
      code: 'HTTP_TIMEOUT',
    });
  });

  it('reports a byte request timeout instead of a bare AbortError', async () => {
    vi.stubGlobal('fetch', abortableFetch());
    await expect(fetchBytes('https://camera.test/segment.ts', { timeout: 10 })).rejects.toMatchObject({
      code: 'HTTP_TIMEOUT',
    });
  });

  it('reports HTTP status errors with a code', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response('missing', { status: 404, statusText: 'Not Found' }),
      ) as unknown as typeof fetch,
    );
    await expect(fetchText('https://camera.test/missing.m3u8')).rejects.toMatchObject({
      code: 'HTTP_STATUS',
    });
  });

  it('aborts a stream that stops sending data', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = {
          getReader: () => ({
            read: () =>
              new Promise<ReadableStreamReadResult<Uint8Array>>((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => {
                  reject(new DOMException('signal is aborted without reason', 'AbortError'));
                });
              }),
          }),
        };
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          url: 'https://camera.test/live.flv',
          headers: new Headers({ 'content-type': 'video/x-flv' }),
          body,
        } as unknown as Response;
      }) as unknown as typeof fetch,
    );
    const errors: Error[] = [];
    const stream = new HttpStream();
    await stream.start(
      'https://camera.test/live.flv',
      { onData: () => {}, onEnd: () => {}, onError: (err) => errors.push(err) },
      { timeout: 20 },
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ code: 'HTTP_TIMEOUT' });
  });
});
