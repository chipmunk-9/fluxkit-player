/** AAC / ADTS / AudioSpecificConfig helpers. */

export const AAC_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350, 0, 0, 0,
];

export interface AdtsHeader {
  objectType: number;
  sampleRate: number;
  sampleRateIndex: number;
  channels: number;
  frameLength: number;
  headerLength: number;
}

export function parseAdts(data: Uint8Array, offset = 0): AdtsHeader | null {
  if (offset + 7 > data.length) return null;
  if (data[offset] !== 0xff || (data[offset + 1] & 0xf0) !== 0xf0) return null;
  const protectionAbsent = data[offset + 1] & 1;
  const profile = (data[offset + 2] >> 6) & 0x3;
  const sampleRateIndex = (data[offset + 2] >> 2) & 0xf;
  const channelConfig = ((data[offset + 2] & 1) << 2) | ((data[offset + 3] >> 6) & 0x3);
  const frameLength =
    ((data[offset + 3] & 0x3) << 11) | (data[offset + 4] << 3) | ((data[offset + 5] >> 5) & 0x7);
  if (frameLength < 7) return null;
  return {
    objectType: profile + 1,
    sampleRate: AAC_SAMPLE_RATES[sampleRateIndex] || 44100,
    sampleRateIndex,
    channels: channelConfig || 2,
    frameLength,
    headerLength: protectionAbsent ? 7 : 9,
  };
}

export function buildAudioSpecificConfig(
  objectType: number,
  sampleRate: number,
  channels: number,
): Uint8Array {
  let freqIndex = AAC_SAMPLE_RATES.indexOf(sampleRate);
  if (freqIndex < 0 || freqIndex > 12) freqIndex = 4; // 44.1kHz fallback
  const config = (objectType << 11) | (freqIndex << 7) | ((channels & 0xf) << 3);
  return Uint8Array.of((config >> 8) & 0xff, config & 0xff);
}

export interface AudioSpecificConfig {
  objectType: number;
  sampleRate: number;
  channels: number;
}

export function parseAudioSpecificConfig(asc: Uint8Array): AudioSpecificConfig {
  let bit = 0;
  const read = (n: number): number => {
    let v = 0;
    for (let i = 0; i < n; i++) {
      const byte = asc[bit >> 3] ?? 0;
      v = v * 2 + ((byte >> (7 - (bit & 7))) & 1);
      bit++;
    }
    return v;
  };
  let objectType = read(5);
  if (objectType === 31) objectType = 32 + read(6);
  const freqIndex = read(4);
  const sampleRate = freqIndex === 15 ? read(24) : AAC_SAMPLE_RATES[freqIndex] || 44100;
  const channels = read(4);
  return { objectType, sampleRate, channels: channels || 2 };
}

export function aacCodecString(asc?: Uint8Array): string {
  if (!asc || asc.length < 2) return 'mp4a.40.2';
  const { objectType } = parseAudioSpecificConfig(asc);
  return `mp4a.40.${objectType}`;
}
