/** G.711 A-law / μ-law codecs (used by IP cameras inside FLV). */

const ALAW_TABLE = /* @__PURE__ */ buildAlawTable();
const ULAW_TABLE = /* @__PURE__ */ buildUlawTable();

function alawToLinear(byte: number): number {
  const a = byte ^ 0x55;
  let t = (a & 0x0f) << 4;
  const segment = (a & 0x70) >> 4;
  if (segment === 0) t += 8;
  else if (segment === 1) t += 0x108;
  else {
    t += 0x108;
    t <<= segment - 1;
  }
  return a & 0x80 ? t : -t;
}

function ulawToLinear(byte: number): number {
  const u = ~byte & 0xff;
  let t = ((u & 0x0f) << 3) + 0x84;
  t <<= (u & 0x70) >> 4;
  return u & 0x80 ? 0x84 - t : t - 0x84;
}

function buildAlawTable(): Int16Array {
  const table = new Int16Array(256);
  for (let i = 0; i < 256; i++) table[i] = alawToLinear(i);
  return table;
}

function buildUlawTable(): Int16Array {
  const table = new Int16Array(256);
  for (let i = 0; i < 256; i++) table[i] = ulawToLinear(i);
  return table;
}

export type G711Law = 'alaw' | 'ulaw';

export function decodeG711(data: Uint8Array, law: G711Law): Int16Array {
  const table = law === 'alaw' ? ALAW_TABLE : ULAW_TABLE;
  const out = new Int16Array(data.length);
  for (let i = 0; i < data.length; i++) out[i] = table[data[i]];
  return out;
}

export function decodeG711Float(data: Uint8Array, law: G711Law): Float32Array {
  const table = law === 'alaw' ? ALAW_TABLE : ULAW_TABLE;
  const out = new Float32Array(data.length);
  for (let i = 0; i < data.length; i++) out[i] = table[data[i]] / 32768;
  return out;
}
