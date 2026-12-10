/** Message protocol between the player and the optional software-decode worker. */
import type { Track } from '../types';

export interface SoftWorkerInit {
  type: 'init';
  track: Track;
  /** URLs for the optional WASM modules (module workers cannot receive functions). */
  modules?: { avc?: string; openh264?: string; hevc?: string };
}

export interface SoftWorkerDecode {
  type: 'decode';
  id: number;
  data: Uint8Array;
  ptsUs: number;
  keyframe: boolean;
}

export interface SoftWorkerFlush {
  type: 'flush';
  id: number;
}

export interface SoftWorkerClose {
  type: 'close';
}

export type SoftWorkerRequest = SoftWorkerInit | SoftWorkerDecode | SoftWorkerFlush | SoftWorkerClose;

export interface SoftWorkerReady {
  type: 'ready';
  name: string;
}

export interface SoftWorkerFrame {
  ptsUs: number;
  bitmap: ImageBitmap;
}

export interface SoftWorkerFrames {
  type: 'frames';
  id: number;
  frames: SoftWorkerFrame[];
}

export interface SoftWorkerError {
  type: 'error';
  id?: number;
  message: string;
}

export interface SoftWorkerWarning {
  type: 'warning';
  id?: number;
  message: string;
}

export type SoftWorkerResponse = SoftWorkerReady | SoftWorkerFrames | SoftWorkerError | SoftWorkerWarning;

/** The subset of DedicatedWorkerGlobalScope used by installSoftWorker. */
export interface SoftWorkerScope {
  onmessage: ((event: MessageEvent) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
  close(): void;
}
