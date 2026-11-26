/** Parsing of avcC / hvcC configuration records. */
import { ByteReader } from '../utils/bytes';
import { parseAvcSps, type AvcSpsInfo } from './h264';
import { parseHevcSps, type HevcSpsInfo } from './h265';

export interface AvcCConfig {
  nalLengthSize: number;
  sps: Uint8Array[];
  pps: Uint8Array[];
  info: AvcSpsInfo | null;
}

export interface HvcCConfig {
  nalLengthSize: number;
  vps: Uint8Array[];
  sps: Uint8Array[];
  pps: Uint8Array[];
  info: HevcSpsInfo | null;
}

export function parseAvcC(data: Uint8Array): AvcCConfig {
  const sps: Uint8Array[] = [];
  const pps: Uint8Array[] = [];
  let nalLengthSize = 4;
  let info: AvcSpsInfo | null = null;
  if (data.length < 7) return { nalLengthSize, sps, pps, info };

  const r = new ByteReader(data);
  r.u8(); // configurationVersion
  r.u8(); // AVCProfileIndication
  r.u8(); // profile_compatibility
  r.u8(); // AVCLevelIndication
  nalLengthSize = (r.u8() & 3) + 1;
  const numSps = r.u8() & 0x1f;
  try {
    for (let i = 0; i < numSps; i++) {
      const len = r.u16();
      sps.push(data.subarray(r.offset, r.offset + len));
      r.skip(len);
    }
    const numPps = r.u8();
    for (let i = 0; i < numPps; i++) {
      const len = r.u16();
      pps.push(data.subarray(r.offset, r.offset + len));
      r.skip(len);
    }
    if (sps.length > 0) info = parseAvcSps(sps[0]);
  } catch {
    // Tolerate truncated config records.
  }
  return { nalLengthSize, sps, pps, info };
}

export function parseHvcC(data: Uint8Array): HvcCConfig {
  const vps: Uint8Array[] = [];
  const sps: Uint8Array[] = [];
  const pps: Uint8Array[] = [];
  let nalLengthSize = 4;
  let info: HevcSpsInfo | null = null;
  if (data.length < 23) return { nalLengthSize, vps, sps, pps, info };

  nalLengthSize = (data[21] & 3) + 1;
  const numArrays = data[22];
  let off = 23;
  try {
    for (let i = 0; i < numArrays; i++) {
      const type = data[off] & 0x3f;
      const count = (data[off + 1] << 8) | data[off + 2];
      off += 3;
      for (let j = 0; j < count; j++) {
        const len = (data[off] << 8) | data[off + 1];
        off += 2;
        const nal = data.subarray(off, off + len);
        off += len;
        if (type === 32) vps.push(nal);
        else if (type === 33) sps.push(nal);
        else if (type === 34) pps.push(nal);
      }
    }
    if (sps.length > 0) info = parseHevcSps(sps[0]);
  } catch {
    // Tolerate truncated config records.
  }
  return { nalLengthSize, vps, sps, pps, info };
}

/** Read a 24-bit signed composition time offset. */
export function readI24(data: Uint8Array, offset: number): number {
  const v = (data[offset] << 16) | (data[offset + 1] << 8) | data[offset + 2];
  return v & 0x800000 ? v - 0x1000000 : v;
}
