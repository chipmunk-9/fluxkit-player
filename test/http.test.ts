import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchBytes, fetchText } from '../src/io/http';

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
});
