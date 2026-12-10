/**
 * H.264 Main/High software decoding through OpenH264 (WASM).
 *
 * h264bsd only handles Baseline; this backend covers Main/High. The KMP glue
 * exposes a synchronous decoder whose output is a packed I420 blob with a
 * 64-byte header.
 */
import type { VideoTrack } from '../types';
import { FluxKitError } from '../types';
import { concatBytes } from '../utils/bytes';
import { parseAvcC } from '../codec/config';
import type { SoftFrame, SoftVideoDecoder } from './types';

function toAnnexB(nal: Uint8Array): Uint8Array {
  return concatBytes(Uint8Array.of(0, 0, 0, 1), nal);
}

function encodeBase64(data: Uint8Array): string {
  const bufferCtor = (
    globalThis as { Buffer?: { from(data: Uint8Array): { toString(enc: string): string } } }
  ).Buffer;
  if (bufferCtor) return bufferCtor.from(data).toString('base64');
  let text = '';
  const chunk = 0x8000;
  for (let i = 0; i < data.length; i += chunk) {
    text += String.fromCharCode(...data.subarray(i, i + chunk));
  }
  return btoa(text);
}

function decodeBase64(text: string): Uint8Array {
  const bufferCtor = (globalThis as { Buffer?: { from(text: string, enc: string): Uint8Array } }).Buffer;
  if (bufferCtor) return new Uint8Array(bufferCtor.from(text, 'base64'));
  const raw = atob(text);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

interface OpenH264Shim {
  versionString(): string;
  decoderCreate(): number;
  decoderDestroy(pointer: number): void;
  decode(pointer: number, payloadBase64: string, pts: number): number;
  flush(pointer: number): number;
  frameBlob(pointer: number): string;
}

interface OpenH264Module {
  default?: ((source?: unknown) => Promise<OpenH264Shim>) | OpenH264Module;
  initOpenH264Kmp?: (source?: unknown) => Promise<OpenH264Shim>;
}

const BLOB_HEADER = 64;
const BLOB_MAGIC = 0x314b4f48;
const BLOB_VERSION = 1;
const OK_OK = 1;

export class OpenH264Decoder implements SoftVideoDecoder {
  readonly name = 'OpenH264';

  private shim: OpenH264Shim | null = null;
  private handle = 0;
  private parameterSets: Uint8Array[] = [];

  async configure(track: VideoTrack): Promise<void> {
    const parsed = parseAvcC(track.codecPrivate);
    this.parameterSets = [...parsed.sps, ...parsed.pps].filter((nal) => nal.length > 0);
    if (this.parameterSets.length === 0) {
      throw new FluxKitError(
        'SOFT_DECODER_NO_CONFIG',
        'avcC has no SPS/PPS; cannot start the software decoder',
      );
    }
  }

  async init(loader: () => Promise<unknown>): Promise<void> {
    const imported = (await loader()) as OpenH264Module;
    const factory =
      imported.initOpenH264Kmp ??
      (typeof imported.default === 'function' ? imported.default : imported.default?.initOpenH264Kmp);
    if (typeof factory !== 'function') {
      throw new FluxKitError('SOFT_DECODER_MISSING', 'OpenH264 module does not export an initializer');
    }
    const shim = await factory();
    this.shim = shim;
    this.handle = shim.decoderCreate();
    if (!this.handle) throw new FluxKitError('SOFT_DECODER_FAILED', 'OpenH264 decoderCreate failed');
  }

  decode(annexB: Uint8Array, ptsUs: number, keyframe: boolean): SoftFrame[] {
    const shim = this.shim;
    if (!shim || !this.handle) return [];
    const parts: Uint8Array[] = [];
    if (keyframe) for (const nal of this.parameterSets) parts.push(toAnnexB(nal));
    parts.push(annexB);
    const code = shim.decode(this.handle, encodeBase64(concatBytes(...parts)), ptsUs);
    if (code < 0) throw new FluxKitError('SOFT_DECODE_FAILED', `OpenH264 decode failed (${code})`);
    if (code !== OK_OK) return [];
    return this.takeFrame(ptsUs);
  }

  reset(): void {
    const shim = this.shim;
    if (!shim) return;
    try {
      shim.decoderDestroy(this.handle);
      this.handle = shim.decoderCreate();
    } catch {
      this.handle = 0;
    }
  }

  flush(): SoftFrame[] {
    const shim = this.shim;
    if (!shim || !this.handle) return [];
    const code = shim.flush(this.handle);
    if (code !== OK_OK) return [];
    return this.takeFrame(0);
  }

  private takeFrame(fallbackPts: number): SoftFrame[] {
    const shim = this.shim;
    if (!shim || !this.handle) return [];
    const encoded = shim.frameBlob(this.handle);
    const colon = encoded.indexOf(':');
    if (colon < 0) return [];
    const status = Number(encoded.slice(0, colon));
    if (status !== OK_OK) return [];
    const blob = decodeBase64(encoded.slice(colon + 1));
    if (blob.byteLength < BLOB_HEADER) return [];
    const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
    if (view.getUint32(0, true) !== BLOB_MAGIC || view.getInt32(4, true) !== BLOB_VERSION) {
      throw new FluxKitError('SOFT_FRAME_BAD_LAYOUT', 'OpenH264 returned an unknown frame blob');
    }
    const width = view.getInt32(8, true);
    const height = view.getInt32(12, true);
    const ySize = view.getInt32(40, true);
    const uSize = view.getInt32(44, true);
    const vSize = view.getInt32(48, true);
    const pts = Number(view.getBigInt64(32, true));
    const chromaWidth = Math.ceil(width / 2);
    const chromaHeight = Math.ceil(height / 2);
    if (blob.byteLength < BLOB_HEADER + ySize + uSize + vSize) return [];
    const payload = blob.subarray(BLOB_HEADER);
    return [
      {
        ptsUs: Number.isFinite(pts) && pts > 0 ? pts : fallbackPts,
        width,
        height,
        crop: { left: 0, top: 0, width, height },
        y: { bytes: payload.subarray(0, ySize), width, height, stride: width },
        u: {
          bytes: payload.subarray(ySize, ySize + uSize),
          width: chromaWidth,
          height: chromaHeight,
          stride: chromaWidth,
        },
        v: {
          bytes: payload.subarray(ySize + uSize),
          width: chromaWidth,
          height: chromaHeight,
          stride: chromaWidth,
        },
      },
    ];
  }

  close(): void {
    try {
      this.shim?.decoderDestroy(this.handle);
    } catch {
      // ignore
    }
    this.shim = null;
    this.handle = 0;
  }
}
