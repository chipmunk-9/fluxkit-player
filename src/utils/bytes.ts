/** Low-level byte helpers: readers, writers, boxes, text. */

export function toUint8(input: ArrayBuffer | ArrayBufferView): Uint8Array {
  if (input instanceof Uint8Array) return input;
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  return new Uint8Array(input);
}

export function concatBytes(...chunks: (Uint8Array | undefined | null)[]): Uint8Array {
  let total = 0;
  for (const c of chunks) if (c) total += c.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    if (!c) continue;
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

const latin1Encoder = /* @__PURE__ */ new TextEncoder();

export function ascii(str: string): Uint8Array {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
  return out;
}

export function utf8(str: string): Uint8Array {
  return latin1Encoder.encode(str);
}

export function readAscii(data: Uint8Array, start = 0, end = data.length): string {
  let s = '';
  for (let i = start; i < end; i++) s += String.fromCharCode(data[i]);
  return s;
}

export function hex(value: number, digits = 2): string {
  return value.toString(16).toUpperCase().padStart(digits, '0').slice(-digits);
}

export function toHex(data: Uint8Array, limit = 32): string {
  let s = '';
  for (let i = 0; i < Math.min(data.length, limit); i++) s += hex(data[i]);
  return data.length > limit ? `${s}…` : s;
}

export class ByteReader {
  readonly data: Uint8Array;
  readonly view: DataView;
  offset: number;

  constructor(data: Uint8Array | ArrayBuffer, offset = 0) {
    this.data = data instanceof Uint8Array ? data : new Uint8Array(data);
    this.view = new DataView(this.data.buffer, this.data.byteOffset, this.data.byteLength);
    this.offset = offset;
  }

  get remaining(): number {
    return this.data.length - this.offset;
  }

  get eof(): boolean {
    return this.offset >= this.data.length;
  }

  private need(n: number): void {
    if (this.offset + n > this.data.length) {
      throw new RangeError(`ByteReader: need ${n} bytes at ${this.offset}, have ${this.remaining}`);
    }
  }

  u8(): number {
    this.need(1);
    return this.data[this.offset++];
  }

  u16(): number {
    this.need(2);
    const v = this.view.getUint16(this.offset);
    this.offset += 2;
    return v;
  }

  i16(): number {
    this.need(2);
    const v = this.view.getInt16(this.offset);
    this.offset += 2;
    return v;
  }

  u24(): number {
    this.need(3);
    const d = this.data;
    const o = this.offset;
    this.offset += 3;
    return (d[o] << 16) | (d[o + 1] << 8) | d[o + 2];
  }

  i24(): number {
    const v = this.u24();
    return v & 0x800000 ? v - 0x1000000 : v;
  }

  u32(): number {
    this.need(4);
    const v = this.view.getUint32(this.offset);
    this.offset += 4;
    return v;
  }

  i32(): number {
    this.need(4);
    const v = this.view.getInt32(this.offset);
    this.offset += 4;
    return v;
  }

  u64(): number {
    this.need(8);
    const hi = this.view.getUint32(this.offset);
    const lo = this.view.getUint32(this.offset + 4);
    this.offset += 8;
    return hi * 0x100000000 + lo;
  }

  f64(): number {
    this.need(8);
    const v = this.view.getFloat64(this.offset);
    this.offset += 8;
    return v;
  }

  fourcc(): string {
    this.need(4);
    const s = readAscii(this.data, this.offset, this.offset + 4);
    this.offset += 4;
    return s;
  }

  bytes(n: number): Uint8Array {
    this.need(n);
    const v = this.data.subarray(this.offset, this.offset + n);
    this.offset += n;
    return v;
  }

  skip(n: number): void {
    this.need(n);
    this.offset += n;
  }

  seek(offset: number): void {
    this.offset = offset;
  }

  /** Read a `size` field that may be 0 (rest of buffer) or 1 (u64 largesize). */
  boxSize(): { size: number; headerSize: number } {
    const start = this.offset;
    const size32 = this.u32();
    const type = this.fourcc();
    void type;
    let size = size32;
    let headerSize = 8;
    if (size32 === 1) {
      size = this.u64();
      headerSize = 16;
    } else if (size32 === 0) {
      size = this.data.length - start;
    }
    return { size, headerSize };
  }
}

export class ByteWriter {
  private buf: Uint8Array;
  private view: DataView;
  private pos = 0;

  constructor(initialSize = 256) {
    this.buf = new Uint8Array(initialSize);
    this.view = new DataView(this.buf.buffer);
  }

  private ensure(n: number): void {
    if (this.pos + n <= this.buf.length) return;
    let cap = Math.max(this.buf.length * 2, 256);
    while (cap < this.pos + n) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
    this.view = new DataView(next.buffer);
  }

  get length(): number {
    return this.pos;
  }

  u8(v: number): this {
    this.ensure(1);
    this.buf[this.pos++] = v & 0xff;
    return this;
  }

  u16(v: number): this {
    this.ensure(2);
    this.view.setUint16(this.pos, v & 0xffff);
    this.pos += 2;
    return this;
  }

  i16(v: number): this {
    this.ensure(2);
    this.view.setInt16(this.pos, v);
    this.pos += 2;
    return this;
  }

  u24(v: number): this {
    this.ensure(3);
    this.buf[this.pos++] = (v >>> 16) & 0xff;
    this.buf[this.pos++] = (v >>> 8) & 0xff;
    this.buf[this.pos++] = v & 0xff;
    return this;
  }

  u32(v: number): this {
    this.ensure(4);
    this.view.setUint32(this.pos, v >>> 0);
    this.pos += 4;
    return this;
  }

  i32(v: number): this {
    this.ensure(4);
    this.view.setInt32(this.pos, v | 0);
    this.pos += 4;
    return this;
  }

  u64(v: number): this {
    const hi = Math.floor(v / 0x100000000);
    const lo = v >>> 0;
    this.u32(hi);
    this.u32(lo);
    return this;
  }

  f64(v: number): this {
    this.ensure(8);
    this.view.setFloat64(this.pos, v);
    this.pos += 8;
    return this;
  }

  raw(data: Uint8Array): this {
    this.ensure(data.length);
    this.buf.set(data, this.pos);
    this.pos += data.length;
    return this;
  }

  fourcc(type: string): this {
    this.ensure(4);
    for (let i = 0; i < 4; i++) this.buf[this.pos++] = type.charCodeAt(i) & 0xff;
    return this;
  }

  /** Write a NUL-terminated UTF-8 string. */
  cstring(str: string): this {
    for (let i = 0; i < str.length; i++) this.u8(str.charCodeAt(i) & 0xff);
    this.u8(0);
    return this;
  }

  toUint8Array(): Uint8Array {
    return this.buf.slice(0, this.pos);
  }
}

/** mp4 box: [size u32][type][payload] */
export function box(type: string, ...payload: (Uint8Array | undefined)[]): Uint8Array {
  const body = concatBytes(...payload);
  const out = new Uint8Array(8 + body.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i) & 0xff;
  out.set(body, 8);
  return out;
}

/** mp4 full box with version + 24-bit flags. */
export function fullBox(
  type: string,
  version: number,
  flags: number,
  ...payload: (Uint8Array | undefined)[]
): Uint8Array {
  const w = new ByteWriter();
  w.u8(version).u24(flags);
  return box(type, w.toUint8Array(), ...payload);
}

/** 16.16 fixed point. */
export function fixed1616(v: number): number {
  return Math.round(v * 65536) >>> 0;
}
