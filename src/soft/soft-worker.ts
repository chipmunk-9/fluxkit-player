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
import type { SoftFrame, SoftVideoDecoder } from './types';
import type {
  SoftWorkerFrames,
  SoftWorkerRequest,
  SoftWorkerResponse,
  SoftWorkerScope,
} from './worker-protocol';

function clamp(value: number): number {
  return value < 0 ? 0 : value > 255 ? 255 : value;
}

/** Reusable OffscreenCanvas + YUV→RGBA conversion. */
class BitmapConverter {
  private canvas: OffscreenCanvas | null = null;
  private ctx: OffscreenCanvasRenderingContext2D | null = null;

  convert(frame: SoftFrame): ImageBitmap {
    const width = frame.crop.width;
    const height = frame.crop.height;
    if (!this.canvas || this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas = new OffscreenCanvas(width, height);
      this.ctx = this.canvas.getContext('2d');
    }
    const ctx = this.ctx;
    if (!ctx) throw new Error('OffscreenCanvas 2D context is unavailable');

    const image = ctx.createImageData(width, height);
    const out = image.data;
    const { y, u, v } = frame;
    let index = 0;
    for (let row = 0; row < height; row++) {
      const lumaRow = (frame.crop.top + row) * y.stride + frame.crop.left;
      const chromaRow = ((frame.crop.top + row) >> 1) * u.stride + (frame.crop.left >> 1);
      for (let col = 0; col < width; col++) {
        const luma = y.bytes[lumaRow + col] - 16;
        const cb = u.bytes[chromaRow + (col >> 1)] - 128;
        const cr = v.bytes[chromaRow + (col >> 1)] - 128;
        const c = 1.164 * luma;
        out[index++] = clamp(c + 1.596 * cr);
        out[index++] = clamp(c - 0.813 * cr - 0.391 * cb);
        out[index++] = clamp(c + 2.018 * cb);
        out[index++] = 255;
      }
    }
    ctx.putImageData(image, 0, 0);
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
    post(
      message,
      out.map((frame) => frame.bitmap) as Transferable[],
    );
  };

  const handle = async (message: SoftWorkerRequest): Promise<void> => {
    if (message.type === 'init') {
      const track = message.track as VideoTrack;
      const instance: SoftVideoDecoder = track.codec === 'hevc' ? new Libde265Decoder() : new H264BsdDecoder();
      await instance.configure(track);
      const modules = message.modules;
      const loader =
        track.codec === 'hevc'
          ? modules?.hevc
            ? () => import(/* @vite-ignore */ modules.hevc!)
            : undefined
          : modules?.avc
            ? () => import(/* @vite-ignore */ modules.avc!)
            : undefined;
      await instance.init(
        loader ??
          (track.codec === 'hevc'
            ? () => import('@yume-chan/libde265')
            : () => import('@yume-chan/h264bsd')),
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
      sendFrames(message.id, decoder.decode(message.data, message.ptsUs, message.keyframe));
      return;
    }
    if (message.type === 'flush') {
      sendFrames(message.id, decoder.flush());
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
