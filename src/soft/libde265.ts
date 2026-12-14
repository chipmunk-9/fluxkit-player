/** H.265 software decoding through libde265 compiled to WebAssembly. */
import type { VideoTrack } from '../types';
import { FluxKitError } from '../types';
import { splitAnnexB } from '../codec/h264';
import { parseHvcC } from '../codec/config';
import type { SoftFrame, SoftPlane, SoftVideoDecoder } from './types';

function copyPlane(plane: { width: number; height: number; stride: number; bytes: Uint8Array }): SoftPlane {
  return {
    width: plane.width,
    height: plane.height,
    stride: plane.stride,
    bytes: plane.bytes.slice(0, plane.stride * plane.height),
  };
}

export interface Libde265Options {
  /**
   * Copy planes out of WASM memory. Disable in a worker only when the caller
   * consumes/renders each frame before the next decode call.
   */
  copyPlanes?: boolean;
}

export class Libde265Decoder implements SoftVideoDecoder {
  readonly name = 'libde265';

  private module: any = null;
  private decoder: any = null;
  private parameterSets: Uint8Array[] = [];
  private readonly copyPlanes: boolean;

  constructor(options: Libde265Options = {}) {
    this.copyPlanes = options.copyPlanes ?? true;
  }

  async configure(track: VideoTrack): Promise<void> {
    const parsed = parseHvcC(track.codecPrivate);
    this.parameterSets = [...parsed.vps, ...parsed.sps, ...parsed.pps].filter((nal) => nal.length > 0);
    if (this.parameterSets.length === 0) {
      throw new FluxKitError(
        'SOFT_DECODER_NO_CONFIG',
        'hvcC has no VPS/SPS/PPS; cannot start the software decoder',
      );
    }
  }

  /** Must be called once the module factory is available. */
  async init(loader: () => Promise<unknown>): Promise<void> {
    const imported = (await loader()) as any;
    const factory = imported?.default ?? imported?.initialize ?? imported;
    if (typeof factory !== 'function') {
      throw new FluxKitError('SOFT_DECODER_MISSING', 'libde265 module does not export an initializer');
    }
    this.module = await factory();
    this.decoder = new this.module.Decoder();
  }

  decode(annexB: Uint8Array, ptsUs: number, keyframe: boolean): SoftFrame[] {
    if (!this.decoder) return [];
    const pts = BigInt(Math.round(ptsUs));

    if (keyframe) {
      for (const nal of this.parameterSets) this.decoder.pushNal(nal, pts);
    }

    for (const nal of splitAnnexB(annexB)) {
      if (nal.length > 0) this.decoder.pushNal(nal, pts);
    }
    this.decoder.pushEndOfFrame();

    return this.drain();
  }

  reset(): void {
    try {
      this.decoder?.reset();
    } catch {
      // ignore
    }
  }

  flush(): SoftFrame[] {
    if (!this.decoder) return [];
    try {
      this.decoder.flushData();
    } catch {
      // ignore
    }
    return this.drain();
  }

  private drain(): SoftFrame[] {
    const frames: SoftFrame[] = [];
    for (let guard = 0; guard < 16; guard++) {
      const result = this.decoder.decode();
      if (result.error === this.module.Error.ERROR_WAITING_FOR_INPUT_DATA) break;
      if (!this.module.isOk(result.error)) break;

      const image = this.decoder.getNextPicture();
      if (image) {
        const width = image.getWidth(0);
        const height = image.getHeight(0);
        const y = image.getImagePlane(0);
        const u = image.getImagePlane(1);
        const v = image.getImagePlane(2);
        const plane = (value: typeof y) =>
          this.copyPlanes
            ? copyPlane(value)
            : {
                width: value.width,
                height: value.height,
                stride: value.stride,
                bytes: value.bytes.subarray(0, value.stride * value.height),
              };
        const frame: SoftFrame = {
          ptsUs: Number(image.pts),
          width,
          height,
          crop: { left: 0, top: 0, width, height },
          y: plane(y),
          u: plane(u),
          v: plane(v),
        };
        if (this.copyPlanes) image.delete();
        else frame.release = () => image.delete();
        frames.push(frame);
      }
      if (!result.more) break;
    }
    return frames;
  }

  close(): void {
    try {
      this.decoder?.delete();
    } catch {
      // ignore
    }
    this.decoder = null;
    this.module = null;
  }
}
