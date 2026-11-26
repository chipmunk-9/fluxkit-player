/** RTP parsing and payload depacketizers (H.264, H.265, AAC). */
import { concatBytes } from '../utils/bytes';

export interface RtpPacket {
  marker: boolean;
  payloadType: number;
  sequence: number;
  timestamp: number;
  ssrc: number;
  payload: Uint8Array;
}

export function parseRtp(data: Uint8Array): RtpPacket | null {
  if (data.length < 12) return null;
  if (data[0] >> 6 !== 2) return null;

  const padding = (data[0] >> 5) & 1;
  const extension = (data[0] >> 4) & 1;
  const csrcCount = data[0] & 0x0f;
  const marker = (data[1] & 0x80) !== 0;
  const payloadType = data[1] & 0x7f;
  const sequence = (data[2] << 8) | data[3];
  const timestamp = (((data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7]) >>> 0);
  const ssrc = (((data[8] << 24) | (data[9] << 16) | (data[10] << 8) | data[11]) >>> 0);

  let offset = 12 + csrcCount * 4;
  if (extension) {
    if (offset + 4 > data.length) return null;
    const extLength = (((data[offset + 2] << 8) | data[offset + 3]) * 4);
    offset += 4 + extLength;
  }
  let end = data.length;
  if (padding && end > offset) end -= data[end - 1];
  if (end < offset) end = offset;

  return {
    marker,
    payloadType,
    sequence,
    timestamp,
    ssrc,
    payload: data.subarray(offset, end),
  };
}

export interface DepacketizeResult {
  nals?: Uint8Array[];
  aus?: Uint8Array[];
  endOfFrame: boolean;
}

/** RFC 6184 H.264 depacketizer. */
export class H264Depacketizer {
  private fragments: Uint8Array[] = [];

  push(packet: RtpPacket): DepacketizeResult {
    const nals: Uint8Array[] = [];
    const data = packet.payload;
    if (data.length === 0) return { nals, endOfFrame: packet.marker };

    const type = data[0] & 0x1f;
    if (type >= 1 && type <= 23) {
      nals.push(data);
    } else if (type === 24) {
      // STAP-A
      let offset = 1;
      while (offset + 2 <= data.length) {
        const size = (data[offset] << 8) | data[offset + 1];
        offset += 2;
        if (size <= 0 || offset + size > data.length) break;
        nals.push(data.subarray(offset, offset + size));
        offset += size;
      }
    } else if (type === 28) {
      // FU-A
      if (data.length < 2) return { nals, endOfFrame: packet.marker };
      const fuHeader = data[1];
      const start = (fuHeader & 0x80) !== 0;
      const end = (fuHeader & 0x40) !== 0;
      if (start) {
        this.fragments = [Uint8Array.of((data[0] & 0xe0) | (fuHeader & 0x1f))];
      }
      if (this.fragments.length > 0) {
        this.fragments.push(data.subarray(2));
        if (end) {
          nals.push(concatBytes(...this.fragments));
          this.fragments = [];
        }
      }
    }
    return { nals, endOfFrame: packet.marker };
  }
}

/** RFC 7798 H.265 depacketizer. */
export class HevcDepacketizer {
  private fragments: Uint8Array[] = [];

  push(packet: RtpPacket): DepacketizeResult {
    const nals: Uint8Array[] = [];
    const data = packet.payload;
    if (data.length < 2) return { nals, endOfFrame: packet.marker };

    const type = (data[0] >> 1) & 0x3f;
    if (type <= 47) {
      nals.push(data);
    } else if (type === 48) {
      // Aggregation packet
      let offset = 2;
      while (offset + 2 <= data.length) {
        const size = (data[offset] << 8) | data[offset + 1];
        offset += 2;
        if (size <= 0 || offset + size > data.length) break;
        nals.push(data.subarray(offset, offset + size));
        offset += size;
      }
    } else if (type === 49) {
      // Fragmentation unit
      if (data.length < 3) return { nals, endOfFrame: packet.marker };
      const fuHeader = data[2];
      const start = (fuHeader & 0x80) !== 0;
      const end = (fuHeader & 0x40) !== 0;
      if (start) {
        const header0 = ((fuHeader & 0x3f) << 1) | (data[0] & 0x01);
        this.fragments = [Uint8Array.of(header0, data[1])];
      }
      if (this.fragments.length > 0) {
        this.fragments.push(data.subarray(3));
        if (end) {
          nals.push(concatBytes(...this.fragments));
          this.fragments = [];
        }
      }
    }
    return { nals, endOfFrame: packet.marker };
  }
}

/** RFC 3640 AAC depacketizer (mpeg4-generic, AAC-hbr). */
export class AacDepacketizer {
  constructor(private readonly sizeLengthBits = 13) {}

  push(packet: RtpPacket): DepacketizeResult {
    const data = packet.payload;
    const aus: Uint8Array[] = [];
    if (data.length < 2) return { aus, endOfFrame: packet.marker };

    const auHeaderBits = (data[0] << 8) | data[1];
    if (auHeaderBits === 0) {
      aus.push(data.subarray(2));
      return { aus, endOfFrame: packet.marker };
    }

    const count = Math.floor(auHeaderBits / 16);
    const headerBytes = Math.ceil(auHeaderBits / 8);
    let offset = 2 + headerBytes;

    for (let i = 0; i < count; i++) {
      const h = (data[2 + i * 2] << 8) | data[3 + i * 2];
      const sizeBits = (h >> 3) & ((1 << this.sizeLengthBits) - 1);
      const size = Math.ceil(sizeBits / 8);
      if (size <= 0 || offset + size > data.length) break;
      aus.push(data.subarray(offset, offset + size));
      offset += size;
    }
    return { aus, endOfFrame: packet.marker };
  }
}
