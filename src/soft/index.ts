/** WASM software decoder factory (H.265 via libde265, H.264 via h264bsd). */
import type { VideoTrack } from '../types';
import { FluxKitError } from '../types';
import { Libde265Decoder } from './libde265';
import { H264BsdDecoder } from './h264bsd';
import type { SoftModuleLoader, SoftVideoDecoder } from './types';

export interface SoftLoaders {
  avc?: SoftModuleLoader;
  hevc?: SoftModuleLoader;
}

const defaultHevcLoader: SoftModuleLoader = () => import(/* @vite-ignore */ '@yume-chan/libde265');
const defaultAvcLoader: SoftModuleLoader = () => import(/* @vite-ignore */ '@yume-chan/h264bsd');

export async function createSoftwareDecoder(
  track: VideoTrack,
  loaders: SoftLoaders = {},
): Promise<SoftVideoDecoder> {
  const isHevc = track.codec === 'hevc';
  const decoder: SoftVideoDecoder = isHevc ? new Libde265Decoder() : new H264BsdDecoder();
  await decoder.configure(track);

  const loader = isHevc ? (loaders.hevc ?? defaultHevcLoader) : (loaders.avc ?? defaultAvcLoader);
  try {
    await decoder.init(loader);
  } catch (err) {
    if (err instanceof FluxKitError) throw err;
    throw new FluxKitError(
      'SOFT_DECODER_MISSING',
      `failed to load the WASM ${isHevc ? 'HEVC' : 'H.264'} decoder. ` +
        `Install @yume-chan/${isHevc ? 'libde265' : 'h264bsd'} or provide softDecode.loaders.`,
      err,
    );
  }
  return decoder;
}

export type { SoftFrame, SoftPlane, SoftVideoDecoder } from './types';
export { installSoftWorker } from './soft-worker';
export type { SoftWorkerRequest, SoftWorkerResponse, SoftWorkerScope } from './worker-protocol';
