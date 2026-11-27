/**
 * Worker-side software decoding.
 *
 * Users create a tiny module worker that imports the player and calls
 * `installSoftWorker(self)`. Decoding and YUV→RGB conversion both happen in the
 * worker; the main thread only receives `ImageBitmap` frames (drawn with 2D
 * canvas), so screenshot/recording keep working.
 *
 *   // soft-worker.js
 *   import { installSoftWorker } from 'fluxkit-player';
 *   installSoftWorker(self);
 */
import type { VideoTrack } from '../types';
import { Libde265Decoder } from './libde265';
import { H264BsdDecoder } from './h264bsd';
import { OpenH264Decoder } from './openh264';
import type { SoftFrame, SoftVideoDecoder } from './types';
import type {
  SoftWorkerFrames,
  SoftWorkerRequest,
  SoftWorkerResponse,
  SoftWorkerScope,
} from './worker-protocol';

/**
 * Reusable OffscreenCanvas + YUV→RGBA conversion.
 *
 * Uses fixed-point lookup tables and reuses the ImageData buffer; at 1080p this
 * is ~1.4× faster than the straightforward float implementation and avoids an
 * 8 MB allocation per frame.
 */
class BitmapConverter {
  private canvas: OffscreenCanvas | null = null;
  private ctx: OffscreenCanvasRenderingContext2D | null = null;
  private image: ImageData | null = null;
  private width = 0;
  private height = 0;

  private readonly luma = new Int32Array(256);
  private readonly cbBlue = new Int32Array(256);
  private readonly cbGreen = new Int32Array(256);
  private readonly crGreen = new Int32Array(256);
  private readonly crRed = new Int32Array(256);

  constructor() {
    for (let i = 0; i < 256; i++) {
      this.luma[i] = (298 * (i - 16) + 128) >> 8;
      const chroma = i - 128;
      this.crRed[i] = (409 * chroma) >> 8;
      this.cbGreen[i] = (-100 * chroma) >> 8;
      this.crGreen[i] = (-208 * chroma) >> 8;
      this.cbBlue[i] = (516 * chroma) >> 8;
    }
  }

  convert(frame: SoftFrame): ImageBitmap {
    const width = frame.crop.width;
    const height = frame.crop.height;
    if (!this.canvas || this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas = new OffscreenCanvas(width, height);
      this.ctx = this.canvas.getContext('2d');
      this.image = null;
    }
    const ctx = this.ctx;
    if (!ctx) throw new Error('OffscreenCanvas 2D context is unavailable');

    if (!this.image || this.width !== width || this.height !== height) {
      this.image = ctx.createImageData(width, height);
      this.width = width;
      this.height = height;
    }
    const out = this.image.data;
    const { y, u, v } = frame;
    let index = 0;
    for (let row = 0; row < height; row++) {
      const lumaRow = (frame.crop.top + row) * y.stride + frame.crop.left;
      const chromaRow = ((frame.crop.top + row) >> 1) * u.stride + (frame.crop.left >> 1);
      for (let col = 0; col < width; col++) {
        const base = this.luma[y.bytes[lumaRow + col]];
        const cb = u.bytes[chromaRow + (col >> 1)];
        const cr = v.bytes[chromaRow + (col >> 1)];
        out[index++] = base + this.crRed[cr];
        out[index++] = base + this.cbGreen[cb] + this.crGreen[cr];
        out[index++] = base + this.cbBlue[cb];
        out[index++] = 255;
      }
    }
    ctx.putImageData(this.image, 0, 0);
    return this.canvas.transferToImageBitmap();
  }
}

export function installSoftWorker(scope: SoftWorkerScope): void {
  let decoder: SoftVideoDecoder | null = null;
  let chain: Promise<void> = Promise.resolve();
  const converter = new BitmapConverter();

  const post = (message: SoftWorkerResponse, transfer: Transferable[] = []): void => {
    scope.postMessage(message, transfer);
  };

  const sendFrames = (id: number, frames: SoftFrame[]): void => {
    const out = frames.map((frame) => ({ ptsUs: frame.ptsUs, bitmap: converter.convert(frame) }));
    const message: SoftWorkerFrames = { type: 'frames', id, frames: out };
    post(message, out.map((frame) => frame.bitmap) as Transferable[]);
  };

  const handle = async (message: SoftWorkerRequest): Promise<void> => {
    if (message.type === 'init') {
      const track = message.track as VideoTrack;
      const profile = track.codec === 'avc' ? (track.codecPrivate[1] ?? 0) : 0;
      const baseline = track.codec === 'avc' && (profile === 66 || profile === 88);
      const instance: SoftVideoDecoder =
        track.codec === 'hevc'
          ? new Libde265Decoder()
          : baseline
            ? new H264BsdDecoder()
            : new OpenH264Decoder();
      await instance.configure(track);
      const modules = message.modules;
      const moduleUrl = track.codec === 'hevc' ? modules?.hevc : baseline ? modules?.avc : modules?.openh264;
      const loader = moduleUrl ? () => import(/* @vite-ignore */ moduleUrl) : undefined;
      await instance.init(
        loader ??
          (track.codec === 'hevc'
            ? () => import('@yume-chan/libde265')
            : baseline
              ? () => import('@yume-chan/h264bsd')
              : () => import('@enaium/openh264-kmp')),
      );
      decoder = instance;
      post({ type: 'ready', name: instance.name });
      return;
    }

    if (message.type === 'close') {
      try {
        decoder?.close();
      } finally {
        decoder = null;
        scope.close();
      }
      return;
    }

    if (!decoder) throw new Error('soft worker is not initialized');
    if (message.type === 'decode') {
      sendFrames(message.id, await decoder.decode(message.data, message.ptsUs, message.keyframe));
      return;
    }
    if (message.type === 'flush') {
      sendFrames(message.id, await decoder.flush());
    }
  };

  scope.onmessage = (event: MessageEvent) => {
    const message = event.data as SoftWorkerRequest;
    chain = chain
      .then(() => handle(message))
      .catch((err) => {
        post({
          type: 'error',
          id: (message as { id?: number }).id,
          message: err instanceof Error ? err.message : String(err),
        });
      });
  };
}
