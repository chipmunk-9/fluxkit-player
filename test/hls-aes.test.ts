import { describe, expect, it } from 'vitest';
import { decryptAes128, importAes128Key, ivForSegment, parseIv, sequenceIv } from '../src/crypto/hls-aes';

const KEY = Uint8Array.from({ length: 16 }, (_, i) => (i * 7 + 3) & 0xff);
const OTHER_KEY = Uint8Array.from({ length: 16 }, (_, i) => (i * 11 + 1) & 0xff);

async function encrypt(iv: Uint8Array, plain: Uint8Array): Promise<Uint8Array> {
  const subtle = globalThis.crypto.subtle;
  const key = await subtle.importKey('raw', KEY as BufferSource, { name: 'AES-CBC' }, false, ['encrypt']);
  const cipher = await subtle.encrypt(
    { name: 'AES-CBC', iv: iv as BufferSource },
    key,
    plain as BufferSource,
  );
  return new Uint8Array(cipher);
}

describe('HLS AES-128', () => {
  it('round-trips a non-block-aligned segment and removes PKCS#7 padding', async () => {
    const plain = Uint8Array.from({ length: 1000 }, (_, i) => i & 0xff);
    const iv = sequenceIv(42);
    const cipher = await encrypt(iv, plain);
    expect(cipher.byteLength).toBe(1008); // PKCS#7 pads 8 bytes

    const key = await importAes128Key(KEY);
    const decrypted = await decryptAes128(key, iv, cipher);
    expect(decrypted).toEqual(plain);
  });

  it('rejects a wrong key', async () => {
    const plain = Uint8Array.from({ length: 64 }, (_, i) => i);
    const cipher = await encrypt(sequenceIv(1), plain);
    const key = await importAes128Key(OTHER_KEY);

    await expect(decryptAes128(key, sequenceIv(1), cipher)).rejects.toMatchObject({
      code: 'HLS_DECRYPT_FAILED',
    });
  });

  it('builds the implicit IV from the media sequence number', () => {
    expect([...sequenceIv(0)]).toEqual(new Array(16).fill(0));
    expect(sequenceIv(1)[15]).toBe(1);
    expect([...sequenceIv(256).slice(14)]).toEqual([1, 0]);
    expect(sequenceIv(2 ** 32)[11]).toBe(1);
    expect([...sequenceIv(2 ** 32).slice(12)]).toEqual([0, 0, 0, 0]);
  });

  it('parses explicit IVs and falls back to the sequence IV', () => {
    expect([...parseIv('0x0102')!.slice(14)]).toEqual([1, 2]);
    expect(parseIv('0X000102030405060708090A0B0C0D0E0F')).toHaveLength(16);
    expect(parseIv('0xzz')).toBeNull();
    expect(parseIv('0x' + '0'.repeat(34))).toBeNull();
    expect(parseIv(undefined)).toBeNull();

    const explicit = ivForSegment('0x11223344556677889900aabbccddeeff', 9);
    expect([...explicit]).toEqual([
      0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0x00, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff,
    ]);
    expect(ivForSegment(undefined, 9)).toEqual(sequenceIv(9));
  });

  it('rejects keys that are not 16 bytes', async () => {
    await expect(importAes128Key(new Uint8Array(15))).rejects.toMatchObject({
      code: 'HLS_KEY_INVALID',
    });
  });
});
