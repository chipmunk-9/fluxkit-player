/** Growable byte queue with cheap append / peek / consume. */
export class ByteBuffer {
  private buf: Uint8Array;
  private start = 0;
  private end = 0;

  constructor(size = 4096) {
    this.buf = new Uint8Array(size);
  }

  get length(): number {
    return this.end - this.start;
  }

  append(data: Uint8Array): void {
    this.ensure(this.length + data.length);
    this.buf.set(data, this.end);
    this.end += data.length;
  }

  private ensure(n: number): void {
    if (n <= this.buf.length - this.start) return;
    const cap = Math.max(this.buf.length * 2, 1024, n);
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(this.start, this.end));
    this.end -= this.start;
    this.start = 0;
    this.buf = next;
  }

  /** Zero-copy view of the next n bytes, or null when not enough data. */
  peek(n: number): Uint8Array | null {
    if (n > this.length) return null;
    return this.buf.subarray(this.start, this.start + n);
  }

  peekByte(offset = 0): number {
    return offset < this.length ? this.buf[this.start + offset] : -1;
  }

  /** Copy out n bytes and advance. */
  consume(n: number): Uint8Array {
    const out = this.buf.slice(this.start, this.start + Math.min(n, this.length));
    this.skip(n);
    return out;
  }

  skip(n: number): void {
    this.start = Math.min(this.start + n, this.end);
    if (this.start === this.end) {
      this.start = 0;
      this.end = 0;
    } else if (this.start > 1024 * 1024 && this.start > this.length * 2) {
      this.buf.copyWithin(0, this.start, this.end);
      this.end -= this.start;
      this.start = 0;
    }
  }

  clear(): void {
    this.start = 0;
    this.end = 0;
  }
}
