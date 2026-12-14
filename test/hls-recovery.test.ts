import { describe, expect, it } from 'vitest';
import { isRecoverableHlsError } from '../src/source/hls';
import { FluxKitError } from '../src/types';

describe('HLS recovery classification', () => {
  it('recovers from transient network and segment errors', () => {
    expect(isRecoverableHlsError(new TypeError('Failed to fetch'))).toBe(true);
    expect(isRecoverableHlsError(new FluxKitError('HTTP_TIMEOUT', 'timeout'))).toBe(true);
    expect(isRecoverableHlsError(new FluxKitError('HTTP_STATUS', 'HTTP 404'))).toBe(true);
    expect(isRecoverableHlsError(new FluxKitError('HLS_DECRYPT_FAILED', 'bad segment'))).toBe(true);
    expect(isRecoverableHlsError(new DOMException('Aborted', 'AbortError'))).toBe(true);
  });

  it('does not hide programming errors', () => {
    expect(isRecoverableHlsError(new TypeError('cannot read properties of undefined'))).toBe(false);
    expect(isRecoverableHlsError(new Error('internal invariant'))).toBe(false);
  });

  it('keeps unsupported encryption/profile errors fatal', () => {
    expect(isRecoverableHlsError(new FluxKitError('HLS_ENCRYPTED', 'SAMPLE-AES'))).toBe(false);
    expect(isRecoverableHlsError(new FluxKitError('HLS_KEY_INVALID', 'bad key'))).toBe(false);
    expect(isRecoverableHlsError(new FluxKitError('HLS_UNSUPPORTED_TRACK', 'codec'))).toBe(false);
  });
});
