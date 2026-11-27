/**
 * HLS AES-128 (CBC + PKCS#7) helpers.
 *
 * Browser playback uses WebCrypto so the key never enters JS; the same API is
 * available in Node for unit tests. HLS encrypts each Media Segment and each
 * LL-HLS Partial Segment as an independent CBC stream.
 */
import { FluxKitError } from '../types';

const AES_BLOCK = 16;

/** Big-endian media sequence number padded to 128 bits (RFC 8216 §5.2). */
export function sequenceIv(sequence: number): Uint8Array {
  const iv = new Uint8Array(AES_BLOCK);
  let value = Number.isFinite(sequence) ? Math.max(0, Math.floor(sequence)) : 0;
  for (let i = AES_BLOCK - 1; i >= 0 && value > 0; i--) {
    iv[i] = value % 256;
    value = Math.floor(value / 256);
  }
  return iv;
}

/** Parse `IV=0x...`; returns null for malformed values. */
export function parseIv(value: string | undefined): Uint8Array | null {
  if (!value) return null;
  let hex = value.trim();
  if (hex.startsWith('0x') || hex.startsWith('0X')) hex = hex.slice(2);
  if (hex.length === 0 || hex.length > AES_BLOCK * 2 || !/^[0-9a-fA-F]+$/.test(hex)) return null;
  hex = hex.padStart(AES_BLOCK * 2, '0');
  const iv = new Uint8Array(AES_BLOCK);
  for (let i = 0; i < AES_BLOCK; i++) iv[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return iv;
}

export function ivForSegment(ivHex: string | undefined, sequence: number): Uint8Array {
  return parseIv(ivHex) ?? sequenceIv(sequence);
}

export async function importAes128Key(raw: Uint8Array): Promise<CryptoKey> {
  if (raw.byteLength !== AES_BLOCK) {
    throw new FluxKitError('HLS_KEY_INVALID', `AES-128 key must be 16 bytes, got ${raw.byteLength}`);
  }
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new FluxKitError(
      'HLS_DECRYPT_UNSUPPORTED',
      'WebCrypto AES-CBC is unavailable (HLS AES-128 requires a secure context)',
    );
  }
  try {
    return await subtle.importKey('raw', raw as BufferSource, { name: 'AES-CBC' }, false, ['decrypt']);
  } catch (err) {
    throw new FluxKitError('HLS_KEY_INVALID', 'could not import the AES-128 key', err);
  }
}

export async function importAes256GcmKey(raw: Uint8Array): Promise<CryptoKey> {
  if (raw.byteLength !== 32) {
    throw new FluxKitError('HLS_KEY_INVALID', `AES-256-GCM key must be 32 bytes, got ${raw.byteLength}`);
  }
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new FluxKitError(
      'HLS_DECRYPT_UNSUPPORTED',
      'WebCrypto AES-GCM is unavailable (HLS AES-256-GCM requires a secure context)',
    );
  }
  try {
    return await subtle.importKey('raw', raw as BufferSource, { name: 'AES-GCM' }, false, ['decrypt']);
  } catch (err) {
    throw new FluxKitError('HLS_KEY_INVALID', 'could not import the AES-256-GCM key', err);
  }
}

/**
 * HLS AES-256-GCM segments are `IV(16) || ciphertext || tag(16)`; WebCrypto
 * expects the tag appended to the ciphertext and the IV passed separately.
 */
export async function decryptAes256Gcm(key: CryptoKey, data: Uint8Array): Promise<Uint8Array> {
  if (data.byteLength < 32) {
    throw new FluxKitError('HLS_DECRYPT_FAILED', 'AES-256-GCM segment is shorter than IV + tag');
  }
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new FluxKitError(
      'HLS_DECRYPT_UNSUPPORTED',
      'WebCrypto AES-GCM is unavailable (HLS AES-256-GCM requires a secure context)',
    );
  }
  try {
    const plain = await subtle.decrypt(
      { name: 'AES-GCM', iv: data.subarray(0, 16) as BufferSource, tagLength: 128 },
      key,
      data.subarray(16) as BufferSource,
    );
    return new Uint8Array(plain);
  } catch (err) {
    throw new FluxKitError(
      'HLS_DECRYPT_FAILED',
      'AES-256-GCM decryption failed (wrong key, corrupt segment, or authentication tag)',
      err,
    );
  }
}

export async function decryptAes128(key: CryptoKey, iv: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new FluxKitError(
      'HLS_DECRYPT_UNSUPPORTED',
      'WebCrypto AES-CBC is unavailable (HLS AES-128 requires a secure context)',
    );
  }
  try {
    const plain = await subtle.decrypt(
      { name: 'AES-CBC', iv: iv as BufferSource },
      key,
      data as BufferSource,
    );
    return new Uint8Array(plain);
  } catch (err) {
    throw new FluxKitError(
      'HLS_DECRYPT_FAILED',
      'AES-128 decryption failed (wrong key/IV or corrupt segment)',
      err,
    );
  }
}
