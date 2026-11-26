import { describe, expect, it } from 'vitest';
import { decodeAmf0, decodeAmf0All, encodeAmf0, encodeAmf0Values } from '../src/protocol/amf0';

describe('AMF0', () => {
  it('round-trips primitives and objects', () => {
    const value = {
      app: 'live',
      width: 1920,
      height: 1080,
      stereo: true,
      nothing: null,
      nested: { code: 'NetStream.Play.Start', level: 'status' },
      list: [1, 2, 3],
    };

    const decoded = decodeAmf0(encodeAmf0(value));
    expect(decoded.value).toMatchObject({
      app: 'live',
      width: 1920,
      height: 1080,
      stereo: true,
      nothing: null,
    });
    expect((decoded.value as Record<string, unknown>).nested).toMatchObject({ level: 'status' });
  });

  it('encodes multiple command values', () => {
    const values = decodeAmf0All(encodeAmf0Values('connect', 1, { app: 'live' }));
    expect(values[0]).toBe('connect');
    expect(values[1]).toBe(1);
    expect(values[2]).toMatchObject({ app: 'live' });
  });

  it('encodes long strings with the 0x0c marker', () => {
    const long = 'x'.repeat(70_000);
    const bytes = encodeAmf0(long);
    expect(bytes[0]).toBe(0x0c);
    expect(decodeAmf0(bytes).value).toBe(long);
  });
});
