/**
 * H.264 software decoding through h264bsd compiled to WebAssembly.
 *
 * h264bsd is a Baseline-profile decoder only; High/Main streams are rejected
 * with a clear error so the player can fall back to native playback instead of
 * showing corrupted frames.
 */
import type { VideoTrack } from '../types';
import { FluxKitError } from '../types';
import { concatBytes } from '../utils/bytes';
import { parseAvcC } from '../codec/config';
import type { SoftFrame, SoftVideoDecoder } from './types';

function toAnnexB(nal: Uint8Array): Uint8Array {
  return concatBytes(Uint8Array.of(0, 0, 0, 1), nal);
}

export class H264BsdDecoder implements SoftVideoDecoder {
  readonly name = 'h264bsd';

  private module: any = null;
  private decoder: any = null;
  private parameterSets: Uint8Array[] = [];
  private picId = 0;
  private readonly ptsById = new Map<number, number>();

  async configure(track: VideoTrack): Promise<void> {
    const parsed = parseAvcC(track.codecPrivate);
    const profile = track.codecPrivate[1] ?? 0;
    // 66 = Baseline, 88 = Extended (usually Baseline-compatible tooling).
    if (profile !== 66 && profile !== 88) {
      throw new FluxKitError(
        'SOFT_PROFILE_UNSUPPORTED',
        `h264bsd only decodes Baseline H.264 (profile ${profile}); use MSE/WebCodecs or transcode on the server`,
      );
    }
    this.parameterSets = [...parsed.sps, ...parsed.pps].filter((nal) => nal.length > 0);
    if (this.parameterSets.length === 0) {
      throw new FluxKitError(
        'SOFT_DECODER_NO_CONFIG',
        'avcC has no SPS/PPS; cannot start the software decoder',
      );
    }
  }

  async init(loader: () => Promise<unknown>): Promise<void> {
    const imported = (await loader()) as any;
    const factory = imported?.default ?? imported?.initialize ?? imported;
    if (typeof factory !== 'function') {
      throw new FluxKitError('SOFT_DECODER_MISSING', 'h264bsd module does not export an initializer');
    }
    this.module = await factory();
    this.decoder = new this.module.Decoder();
  }

  decode(annexB: Uint8Array, ptsUs: number, keyframe: boolean): SoftFrame[] {
    if (!this.decoder) return [];

    const parts: Uint8Array[] = [];
    if (keyframe) for (const nal of this.parameterSets) parts.push(toAnnexB(nal));
    parts.push(annexB);

    const pictureId = this.picId++;
    this.ptsById.set(pictureId, ptsUs);

    const result = this.decoder.decode(concatBytes(...parts), pictureId);
    const pictures: any[] = [];
    if (result.picture) {
      pictures.push(result.picture);
      for (let i = 0; i < (result.extraPictureCount ?? 0); i++) {
        const next = this.decoder.getNextPicture();
        if (next) pictures.push(next);
      }
    }

    return pictures.map((picture) => this.toFrame(picture));
  }

  reset(): void {
    this.ptsById.clear();
    try {
      this.decoder?.reset?.();
    } catch {
      // ignore
    }
  }

  flush(): SoftFrame[] {
    return [];
  }

  private toFrame(picture: any): SoftFrame {
    const info = picture.info;
    const width = info.picWidth as number;
    const height = info.picHeight as number;
    const chromaWidth = Math.ceil(width / 2);
    const chromaHeight = Math.ceil(height / 2);
    const lumaSize = width * height;
    const chromaSize = chromaWidth * chromaHeight;
    const bytes: Uint8Array = picture.bytes;

    const crop = info.cropParams ?? {
      cropLeftOffset: 0,
      cropTopOffset: 0,
      cropOutWidth: width,
      cropOutHeight: height,
    };

    return {
      ptsUs: this.ptsById.get(picture.picId) ?? 0,
      width,
      height,
      crop: {
        left: crop.cropLeftOffset ?? 0,
        top: crop.cropTopOffset ?? 0,
        width: crop.cropOutWidth ?? width,
        height: crop.cropOutHeight ?? height,
      },
      y: { bytes: bytes.subarray(0, lumaSize), width, height, stride: width },
      u: {
        bytes: bytes.subarray(lumaSize, lumaSize + chromaSize),
        width: chromaWidth,
        height: chromaHeight,
        stride: chromaWidth,
      },
      v: {
        bytes: bytes.subarray(lumaSize + chromaSize, lumaSize + chromaSize * 2),
        width: chromaWidth,
        height: chromaHeight,
        stride: chromaWidth,
      },
    };
  }

  close(): void {
    try {
      this.decoder?.delete();
    } catch {
      // ignore
    }
    this.decoder = null;
    this.module = null;
    this.ptsById.clear();
  }
}
