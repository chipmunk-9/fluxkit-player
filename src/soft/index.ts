/** WASM software decoder factory (H.265 via libde265, H.264 via h264bsd). */
import type { VideoTrack } from '../types';
import { FluxKitError } from '../types';
import { Libde265Decoder } from './libde265';
import { H264BsdDecoder } from './h264bsd';
import { OpenH264Decoder } from './openh264';
import type { SoftModuleLoader, SoftVideoDecoder } from './types';

export interface SoftLoaders {
  /** Baseline H.264 (h264bsd). */
  avc?: SoftModuleLoader;
  /** Main/High H.264 (OpenH264). */
  openh264?: SoftModuleLoader;
  hevc?: SoftModuleLoader;
}

const defaultHevcLoader: SoftModuleLoader = () => import(/* @vite-ignore */ '@yume-chan/libde265');
const defaultAvcLoader: SoftModuleLoader = () => import(/* @vite-ignore */ '@yume-chan/h264bsd');
const defaultOpenH264Loader: SoftModuleLoader = () => import(/* @vite-ignore */ '@enaium/openh264-kmp');

export async function createSoftwareDecoder(
  track: VideoTrack,
  loaders: SoftLoaders = {},
): Promise<SoftVideoDecoder> {
  const isHevc = track.codec === 'hevc';
  const profile = track.codec === 'avc' ? (track.codecPrivate[1] ?? 0) : 0;
  const baseline = track.codec === 'avc' && (profile === 66 || profile === 88);
  const decoder: SoftVideoDecoder = isHevc
    ? new Libde265Decoder()
    : baseline
      ? new H264BsdDecoder()
      : new OpenH264Decoder();
  await decoder.configure(track);

  const loader = isHevc
    ? (loaders.hevc ?? defaultHevcLoader)
    : baseline
      ? (loaders.avc ?? defaultAvcLoader)
      : (loaders.openh264 ?? defaultOpenH264Loader);
  try {
    await decoder.init(loader);
  } catch (err) {
    if (err instanceof FluxKitError) throw err;
    const packageName = isHevc
      ? '@yume-chan/libde265'
      : baseline
        ? '@yume-chan/h264bsd'
        : '@enaium/openh264-kmp';
    const reason = err instanceof Error ? `: ${err.message}` : '';
    throw new FluxKitError(
      'SOFT_DECODER_MISSING',
      `failed to load the WASM ${isHevc ? 'HEVC' : baseline ? 'Baseline H.264' : 'H.264 Main/High'} decoder. ` +
        `Install ${packageName} or provide softDecode.loaders${reason}`,
      err,
    );
  }
  return decoder;
}

export type { SoftFrame, SoftPlane, SoftVideoDecoder } from './types';
export { installSoftWorker } from './soft-worker';
export type { SoftWorkerRequest, SoftWorkerResponse, SoftWorkerScope } from './worker-protocol';
