/** AMF0 codec — used by FLV metadata and the RTMP control channel. */
import { ByteWriter, concatBytes } from '../utils/bytes';

export type AmfValue = number | string | boolean | null | undefined | AmfObject | AmfValue[];

export interface AmfObject {
  [key: string]: AmfValue;
}

const decoder = new TextDecoder();

function readUtf8(data: Uint8Array, start: number, length: number): string {
  return decoder.decode(data.subarray(start, start + length));
}

export interface AmfDecodeResult {
  value: AmfValue | undefined;
  offset: number;
}

export function decodeAmf0(data: Uint8Array, offset = 0): AmfDecodeResult {
  if (offset >= data.length) return { value: undefined, offset };
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const marker = data[offset];
  let pos = offset + 1;

  switch (marker) {
    case 0x00: {
      // number
      const value = view.getFloat64(pos);
      return { value, offset: pos + 8 };
    }
    case 0x01: {
      // boolean
      return { value: data[pos] !== 0, offset: pos + 1 };
    }
    case 0x02: {
      // string
      const len = view.getUint16(pos);
      return { value: readUtf8(data, pos + 2, len), offset: pos + 2 + len };
    }
    case 0x03: {
      // object
      pos = offset + 1;
      break;
    }
    case 0x08: {
      // ECMA array: count is advisory only
      pos = offset + 5;
      break;
    }
    case 0x0a: {
      // strict array
      const count = view.getUint32(pos);
      pos += 4;
      const arr: AmfValue[] = [];
      for (let i = 0; i < count; i++) {
        const r = decodeAmf0(data, pos);
        arr.push(r.value as AmfValue);
        pos = r.offset;
      }
      return { value: arr, offset: pos };
    }
    case 0x05:
      return { value: null, offset: pos };
    case 0x06:
      return { value: undefined, offset: pos };
    case 0x0b: {
      // date
      const ms = view.getFloat64(pos);
      return { value: ms, offset: pos + 10 };
    }
    case 0x0c: {
      // long string
      const len = view.getUint32(pos);
      return { value: readUtf8(data, pos + 4, len), offset: pos + 4 + len };
    }
    case 0x10: {
      // typed object: skip class name then read properties as object
      const len = view.getUint16(pos);
      pos += 2 + len;
      break;
    }
    case 0x11: {
      // AMF3 switch — not supported by the RTMP/FLV subset we care about.
      return { value: undefined, offset: pos };
    }
    default:
      return { value: undefined, offset: data.length };
  }

  // Object / ECMA array body: (u16 keyLen, key, value)* until empty key + 0x09.
  const obj: AmfObject = {};
  while (pos + 2 <= data.length) {
    const keyLen = view.getUint16(pos);
    pos += 2;
    if (keyLen === 0) {
      if (data[pos] === 0x09) pos++;
      break;
    }
    const key = readUtf8(data, pos, keyLen);
    pos += keyLen;
    const r = decodeAmf0(data, pos);
    obj[key] = r.value as AmfValue;
    pos = r.offset;
    if (r.offset >= data.length) break;
  }
  return { value: obj, offset: pos };
}

export function decodeAmf0All(data: Uint8Array): AmfValue[] {
  const out: AmfValue[] = [];
  let offset = 0;
  while (offset < data.length) {
    const r = decodeAmf0(data, offset);
    if (r.offset <= offset) break;
    out.push(r.value as AmfValue);
    offset = r.offset;
  }
  return out;
}

function writeString(w: ByteWriter, str: string): void {
  const bytes = new TextEncoder().encode(str);
  if (bytes.length > 0xffff) {
    w.u8(0x0c).u32(bytes.length).raw(bytes);
  } else {
    w.u8(0x02).u16(bytes.length).raw(bytes);
  }
}

export function encodeAmf0(value: AmfValue): Uint8Array {
  const w = new ByteWriter(64);
  encodeInto(w, value);
  return w.toUint8Array();
}

function encodeInto(w: ByteWriter, value: AmfValue): void {
  if (value === null) {
    w.u8(0x05);
    return;
  }
  if (value === undefined) {
    w.u8(0x06);
    return;
  }
  switch (typeof value) {
    case 'number':
      w.u8(0x00).f64(value);
      return;
    case 'boolean':
      w.u8(0x01).u8(value ? 1 : 0);
      return;
    case 'string':
      writeString(w, value);
      return;
    case 'object': {
      if (Array.isArray(value)) {
        w.u8(0x0a).u32(value.length);
        for (const item of value) encodeInto(w, item);
        return;
      }
      w.u8(0x03);
      for (const [key, v] of Object.entries(value)) {
        const bytes = new TextEncoder().encode(key);
        w.u16(bytes.length).raw(bytes);
        encodeInto(w, v);
      }
      w.u16(0).u8(0x09);
      return;
    }
    default:
      w.u8(0x06);
  }
}

export function encodeAmf0Values(...values: AmfValue[]): Uint8Array {
  return concatBytes(...values.map(encodeAmf0));
}
