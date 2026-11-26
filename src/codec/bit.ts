/** Exp-Golomb bit reader used by H.264 / H.265 SPS parsers. */

export class BitReader {
  private readonly data: Uint8Array;
  private bitPos = 0;

  constructor(data: Uint8Array, bitOffset = 0) {
    this.data = data;
    this.bitPos = bitOffset;
  }

  get bitsLeft(): number {
    return this.data.length * 8 - this.bitPos;
  }

  skip(bits: number): void {
    this.bitPos += bits;
  }

  u1(): number {
    const byte = this.data[this.bitPos >> 3];
    if (byte === undefined) throw new RangeError('BitReader: out of data');
    const bit = (byte >> (7 - (this.bitPos & 7))) & 1;
    this.bitPos++;
    return bit;
  }

  /** Read up to 32 bits, big-endian. */
  u(bits: number): number {
    let value = 0;
    for (let i = 0; i < bits; i++) value = value * 2 + this.u1();
    return value;
  }

  ue(): number {
    let zeros = 0;
    while (this.u1() === 0) {
      zeros++;
      if (zeros > 32) throw new RangeError('BitReader: invalid exp-golomb code');
    }
    if (zeros === 0) return 0;
    return Math.pow(2, zeros) - 1 + this.u(zeros);
  }

  se(): number {
    const k = this.ue();
    return k & 1 ? (k + 1) / 2 : -(k / 2);
  }
}

/** Strip H.264/H.265 emulation-prevention bytes (0x00 0x00 0x03 -> 0x00 0x00). */
export function unescapeRbsp(data: Uint8Array): Uint8Array {
  let hasEmulation = false;
  for (let i = 2; i < data.length; i++) {
    if (data[i] === 0x03 && data[i - 1] === 0x00 && data[i - 2] === 0x00) {
      hasEmulation = true;
      break;
    }
  }
  if (!hasEmulation) return data;

  const out = new Uint8Array(data.length);
  let len = 0;
  let zeros = 0;
  for (let i = 0; i < data.length; i++) {
    const byte = data[i];
    if (zeros >= 2 && byte === 0x03) {
      zeros = 0;
      continue;
    }
    out[len++] = byte;
    zeros = byte === 0 ? zeros + 1 : 0;
  }
  return out.subarray(0, len);
}
