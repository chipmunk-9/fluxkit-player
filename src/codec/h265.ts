/** H.265 / HEVC helpers: NAL typing, SPS parsing, hvcC construction. */
import { BitReader, unescapeRbsp } from './bit';
import { ByteWriter, hex } from '../utils/bytes';

export const HEVC_NAL = {
  VPS: 32,
  SPS: 33,
  PPS: 34,
  AUD: 35,
  PREFIX_SEI: 39,
  SUFFIX_SEI: 40,
} as const;

export function hevcNalType(nal: Uint8Array): number {
  return (nal[0] >> 1) & 0x3f;
}

export interface HevcSpsInfo {
  profileSpace: number;
  tier: number;
  profileIdc: number;
  compatFlags: number;
  constraintFlags: Uint8Array; // 6 bytes
  levelIdc: number;
  width: number;
  height: number;
  chromaFormat: number;
  bitDepthLuma: number;
  bitDepthChroma: number;
  maxSubLayers: number;
}

function readProfileTierLevel(
  br: BitReader,
  maxSubLayersMinus1: number,
): {
  profileSpace: number;
  tier: number;
  profileIdc: number;
  compatFlags: number;
  constraintFlags: Uint8Array;
  levelIdc: number;
} {
  const profileSpace = br.u(2);
  const tier = br.u(1);
  const profileIdc = br.u(5);
  const compatFlags = br.u(32);

  const constraint = new Uint8Array(6);
  for (let i = 0; i < 48; i++) {
    const bit = br.u(1);
    if (bit) constraint[i >> 3] |= 0x80 >> (i & 7);
  }

  const levelIdc = br.u(8);

  const subProfilePresent: number[] = [];
  const subLevelPresent: number[] = [];
  for (let i = 0; i < maxSubLayersMinus1; i++) {
    subProfilePresent.push(br.u(1));
    subLevelPresent.push(br.u(1));
  }
  if (maxSubLayersMinus1 > 0) {
    for (let i = maxSubLayersMinus1; i < 8; i++) br.u(2); // reserved_zero_2bits
  }
  for (let i = 0; i < maxSubLayersMinus1; i++) {
    if (subProfilePresent[i]) {
      br.u(2);
      br.u(1);
      br.u(5);
      br.u(32);
      br.u(48);
    }
    if (subLevelPresent[i]) br.u(8);
  }

  return { profileSpace, tier, profileIdc, compatFlags, constraintFlags: constraint, levelIdc };
}

export function parseHevcSps(nal: Uint8Array): HevcSpsInfo {
  const rbsp = unescapeRbsp(nal.subarray(2));
  const br = new BitReader(rbsp);
  br.u(4); // sps_video_parameter_set_id
  const maxSubLayers = br.u(3) + 1;
  br.u(1); // sps_temporal_id_nesting_flag
  const ptl = readProfileTierLevel(br, maxSubLayers - 1);

  br.ue(); // sps_seq_parameter_set_id
  const chromaFormat = br.ue();
  if (chromaFormat === 3) br.u(1);
  const widthLuma = br.ue();
  const heightLuma = br.ue();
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
  const bitDepthLuma = br.ue() + 8;
  const bitDepthChroma = br.ue() + 8;

  const subWidthC = chromaFormat === 1 || chromaFormat === 2 ? 2 : 1;
  const subHeightC = chromaFormat === 1 ? 2 : 1;

  return {
    ...ptl,
    width: widthLuma - (cropLeft + cropRight) * subWidthC,
    height: heightLuma - (cropTop + cropBottom) * subHeightC,
    chromaFormat,
    bitDepthLuma,
    bitDepthChroma,
    maxSubLayers,
  };
}

export function buildHvcC(
  info: HevcSpsInfo,
  vps: Uint8Array,
  sps: Uint8Array,
  pps: Uint8Array,
  lengthSize = 4,
): Uint8Array {
  const w = new ByteWriter();
  w.u8(1); // configurationVersion
  w.u8((info.profileSpace << 6) | (info.tier << 5) | (info.profileIdc & 0x1f));
  w.u32(info.compatFlags >>> 0);
  w.raw(info.constraintFlags.subarray(0, 6));
  w.u8(info.levelIdc);
  w.u16(0xf000); // reserved(4) + min_spatial_segmentation_idc(12) = 0
  w.u8(0xfc); // reserved + parallelismType = 0
  w.u8(0xfc | (info.chromaFormat & 3));
  w.u8(0xf8 | ((info.bitDepthLuma - 8) & 7));
  w.u8(0xf8 | ((info.bitDepthChroma - 8) & 7));
  w.u16(0); // avgFrameRate
  w.u8(((info.maxSubLayers - 1) << 3) | 0x04 | ((lengthSize - 1) & 3)); // numTemporalLayers, temporalIdNested=1, lengthSize
  w.u8(3); // numOfArrays
  const arrays: Array<[number, Uint8Array]> = [
    [HEVC_NAL.VPS, vps],
    [HEVC_NAL.SPS, sps],
    [HEVC_NAL.PPS, pps],
  ];
  for (const [type, nal] of arrays) {
    w.u8(0x80 | (type & 0x3f)); // array_completeness = 1
    w.u16(1);
    w.u16(nal.length);
    w.raw(nal);
  }
  return w.toUint8Array();
}

export function hevcCodecString(hvcC: Uint8Array): string {
  if (hvcC.length < 13) return 'hvc1.1.6.L93.B0';
  const profileSpace = (hvcC[1] >> 6) & 3;
  const tier = (hvcC[1] >> 5) & 1;
  const profileIdc = hvcC[1] & 0x1f;
  const compat = ((hvcC[2] << 24) | (hvcC[3] << 16) | (hvcC[4] << 8) | hvcC[5]) >>> 0;

  // The codec string stores compatibility flags in reverse bit order.
  let reversed = 0;
  for (let i = 0; i < 32; i++) {
    if (compat & (1 << i)) reversed |= 1 << (31 - i);
  }

  const level = hvcC[12];
  const constraints: number[] = [];
  for (let i = 6; i < 12; i++) constraints.push(hvcC[i]);
  while (constraints.length > 0 && constraints[constraints.length - 1] === 0) constraints.pop();

  const prefix = ['', 'A', 'B', 'C'][profileSpace] ?? '';
  let out = `hvc1.${prefix}${profileIdc}.${reversed.toString(16).toUpperCase()}.${tier ? 'H' : 'L'}${level}`;
  for (const c of constraints) out += `.${hex(c)}`;
  return out;
}

/**
 * Codec-string candidates for WebCodecs / MSE support checks. Some platforms
 * reject the exact constraint-byte suffix that we derive from hvcC while
 * accepting the same profile/level in its canonical `B0` form.
 */
export function hevcCodecCandidates(hvcC: Uint8Array): string[] {
  const exact = hevcCodecString(hvcC);
  const parts = exact.split('.');
  const out = new Set<string>([exact]);
  if (parts.length >= 4) {
    const core = parts.slice(0, 4).join('.');
    const body = parts.slice(1, 4).join('.');
    out.add(`${core}.B0`);
    out.add(core);
    out.add(`hev1.${body}.B0`);
    out.add(`hev1.${body}`);
  }
  return [...out];
}

export function isHevcKeyframe(data: Uint8Array, lengthSize = 4): boolean {
  let off = 0;
  while (off + lengthSize <= data.length) {
    let len = 0;
    for (let i = 0; i < lengthSize; i++) len = len * 256 + data[off + i];
    off += lengthSize;
    if (len <= 0 || off >= data.length) return false;
    const type = hevcNalType(data.subarray(off, off + Math.min(len, 2)));
    if (type <= 31) {
      // IRAP pictures (BLA/IDR/CRA) live in 16..23.
      return type >= 16 && type <= 23;
    }
    off += len;
  }
  return false;
}
