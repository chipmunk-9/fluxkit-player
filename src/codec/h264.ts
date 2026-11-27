/** H.264 helpers: Annex-B handling, SPS parsing, avcC construction. */
import { BitReader, unescapeRbsp } from './bit';
import { ByteWriter, concatBytes, hex } from '../utils/bytes';

export const AVC_NAL = {
  SLICE: 1,
  IDR: 5,
  SEI: 6,
  SPS: 7,
  PPS: 8,
  AUD: 9,
} as const;

export function avcNalType(nal: Uint8Array): number {
  return nal[0] & 0x1f;
}

/** Split an Annex-B byte stream into NAL units (start codes removed). */
export function splitAnnexB(data: Uint8Array): Uint8Array[] {
  const nals: Uint8Array[] = [];
  let nalStart = -1;
  let i = 0;
  while (i + 2 < data.length) {
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
      if (nalStart >= 0) {
        let end = i;
        while (end > nalStart && data[end - 1] === 0) end--;
        if (end > nalStart) nals.push(data.subarray(nalStart, end));
      }
      i += 3;
      nalStart = i;
    } else {
      i++;
    }
  }
  if (nalStart >= 0) {
    let end = data.length;
    while (end > nalStart && data[end - 1] === 0) end--;
    if (end > nalStart) nals.push(data.subarray(nalStart, end));
  }
  return nals;
}

/** Convert NAL units to length-prefixed (AVCC) form. */
export function nalsToAvcc(nals: Uint8Array[], lengthSize = 4): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const nal of nals) {
    const len = new Uint8Array(lengthSize);
    const view = new DataView(len.buffer);
    if (lengthSize === 4) view.setUint32(0, nal.length);
    else if (lengthSize === 2) view.setUint16(0, nal.length);
    else {
      len[0] = (nal.length >>> 16) & 0xff;
      len[1] = (nal.length >>> 8) & 0xff;
      len[2] = nal.length & 0xff;
    }
    parts.push(len, nal);
  }
  return concatBytes(...parts);
}

function skipScalingList(br: BitReader, size: number): void {
  let last = 8;
  let next = 8;
  for (let j = 0; j < size; j++) {
    if (next !== 0) next = (last + br.se() + 256) % 256;
    last = next === 0 ? last : next;
  }
}

export interface AvcSpsInfo {
  profile: number;
  compat: number;
  level: number;
  width: number;
  height: number;
  fps?: number;
  chromaFormat: number;
  bitDepthLuma: number;
  bitDepthChroma: number;
}

export function parseAvcSps(nal: Uint8Array): AvcSpsInfo {
  const rbsp = unescapeRbsp(nal.subarray(1));
  const br = new BitReader(rbsp);
  const profile = br.u(8);
  const compat = br.u(8);
  const level = br.u(8);
  br.ue(); // seq_parameter_set_id

  let chromaFormat = 1;
  let bitDepthLuma = 8;
  let bitDepthChroma = 8;

  const highProfile = [100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profile);
  if (highProfile) {
    chromaFormat = br.ue();
    if (chromaFormat === 3) br.u(1); // separate_colour_plane_flag
    bitDepthLuma = br.ue() + 8;
    bitDepthChroma = br.ue() + 8;
    br.u(1); // qpprime_y_zero_transform_bypass_flag
    if (br.u(1)) {
      const lists = chromaFormat === 3 ? 12 : 8;
      for (let i = 0; i < lists; i++) {
        if (br.u(1)) skipScalingList(br, i < 6 ? 16 : 64);
      }
    }
  }

  br.ue(); // log2_max_frame_num_minus4
  const pocType = br.ue();
  if (pocType === 0) {
    br.ue();
  } else if (pocType === 1) {
    br.u(1);
    br.se();
    br.se();
    const cycle = br.ue();
    for (let i = 0; i < cycle; i++) br.se();
  }
  br.ue(); // max_num_ref_frames
  br.u(1); // gaps_in_frame_num_value_allowed_flag
  const widthMbs = br.ue() + 1;
  const heightMapUnits = br.ue() + 1;
  const frameMbsOnly = br.u(1);
  if (!frameMbsOnly) br.u(1);
  br.u(1); // direct_8x8_inference_flag

  let cropLeft = 0;
  let cropRight = 0;
  let cropTop = 0;
  let cropBottom = 0;
  if (br.u(1)) {
    cropLeft = br.ue();
    cropRight = br.ue();
    cropTop = br.ue();
    cropBottom = br.ue();
  }

  const subWidthC = chromaFormat === 1 || chromaFormat === 2 ? 2 : 1;
  const subHeightC = chromaFormat === 1 ? 2 : 1;

  let width = widthMbs * 16 - (cropLeft + cropRight) * subWidthC;
  let height = (2 - frameMbsOnly) * heightMapUnits * 16 - (cropTop + cropBottom) * subHeightC;

  let fps: number | undefined;
  try {
    if (br.u(1)) {
      // vui_parameters
      if (br.u(1)) {
        // aspect_ratio_info
        if (br.u(8) === 255) {
          br.u(16);
          br.u(16);
        }
      }
      if (br.u(1)) br.u(1); // overscan
      if (br.u(1)) {
        // video_signal_type
        br.u(3);
        br.u(1);
        if (br.u(1)) {
          br.u(8);
          br.u(8);
          br.u(8);
        }
      }
      if (br.u(1)) {
        br.ue();
        br.ue();
      }
      if (br.u(1)) {
        const numUnits = br.u(32);
        const timeScale = br.u(32);
        if (numUnits > 0) fps = Math.round((timeScale / (2 * numUnits)) * 100) / 100;
      }
    }
  } catch {
    // VUI is optional and frequently truncated; ignore.
  }

  if (width <= 0 || height <= 0) {
    width = width || 0;
    height = height || 0;
  }

  return { profile, compat, level, width, height, fps, chromaFormat, bitDepthLuma, bitDepthChroma };
}

/** Build an AVCDecoderConfigurationRecord (avcC). */
export function buildAvcC(
  spsList: Uint8Array[],
  ppsList: Uint8Array[],
  info: AvcSpsInfo,
  lengthSize = 4,
): Uint8Array {
  const w = new ByteWriter();
  w.u8(1);
  w.u8(info.profile);
  w.u8(info.compat);
  w.u8(info.level);
  w.u8(0xfc | ((lengthSize - 1) & 3));
  w.u8(0xe0 | (spsList.length & 0x1f));
  for (const sps of spsList) {
    w.u16(sps.length);
    w.raw(sps);
  }
  w.u8(ppsList.length & 0xff);
  for (const pps of ppsList) {
    w.u16(pps.length);
    w.raw(pps);
  }
  return w.toUint8Array();
}

export function avcCodecString(avcC: Uint8Array): string {
  if (avcC.length < 4) return 'avc1.42E01E';
  return `avc1.${hex(avcC[1])}${hex(avcC[2])}${hex(avcC[3])}`;
}

export function avcProfileLevel(avcC: Uint8Array): { profile: number; level: number; compat: number } {
  return { profile: avcC[1] ?? 0, compat: avcC[2] ?? 0, level: avcC[3] ?? 0 };
}

/** Convert an AVCC access unit back to Annex-B (used by gateways / debugging). */
export function avccToAnnexB(data: Uint8Array, lengthSize = 4): Uint8Array {
  const parts: Uint8Array[] = [];
  let off = 0;
  while (off + lengthSize <= data.length) {
    let len = 0;
    for (let i = 0; i < lengthSize; i++) len = len * 256 + data[off + i];
    off += lengthSize;
    if (len <= 0 || off + len > data.length) break;
    parts.push(Uint8Array.of(0, 0, 0, 1), data.subarray(off, off + len));
    off += len;
  }
  return concatBytes(...parts);
}

/** True when the first NAL in an access unit is an IDR slice. */
export function isAvcKeyframe(data: Uint8Array, lengthSize = 4): boolean {
  let off = 0;
  while (off + lengthSize <= data.length) {
    let len = 0;
    for (let i = 0; i < lengthSize; i++) len = len * 256 + data[off + i];
    off += lengthSize;
    if (len <= 0 || off >= data.length) return false;
    const type = data[off] & 0x1f;
    if (type === AVC_NAL.IDR || type === AVC_NAL.SPS) return true;
    if (type === AVC_NAL.SEI || type === AVC_NAL.AUD) {
      off += len;
      continue;
    }
    return false;
  }
  return false;
}
