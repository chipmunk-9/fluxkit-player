/** Shared types for the WASM software decoding backends. */
import type { VideoTrack } from '../types';

export interface SoftPlane {
  bytes: Uint8Array;
  width: number;
  height: number;
  stride: number;
}

export interface SoftFrame {
  /** Presentation timestamp in microseconds. */
  ptsUs: number;
  /** Luma plane size (the texture coordinate space). */
  width: number;
  height: number;
  /** Visible area inside the luma plane. */
  crop: { left: number; top: number; width: number; height: number };
  y: SoftPlane;
  u: SoftPlane;
  v: SoftPlane;
  /** Release decoder-owned memory after the frame has been consumed. */
  release?: () => void;
}

export interface SoftVideoDecoder {
  readonly name: string;
  /** Read stream configuration (SPS/PPS/VPS) from the track. */
  configure(track: VideoTrack): Promise<void>;
  /** Load the WebAssembly module and create the decoder instance. */
  init(loader: SoftModuleLoader): Promise<void>;
  /** `annexB` is one complete access unit (start codes included). */
  decode(annexB: Uint8Array, ptsUs: number, keyframe: boolean): SoftFrame[] | Promise<SoftFrame[]>;
  flush(): SoftFrame[] | Promise<SoftFrame[]>;
  /** Drop decoder state; the next keyframe restarts decoding. */
  reset?(): void;
  close(): void;
}

export type SoftModuleLoader = () => Promise<unknown>;
