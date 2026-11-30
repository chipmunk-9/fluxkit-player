/** Pure HLS ABR decision, kept separate from network/state for testability. */
import type { HlsVariant } from '../demux/hls';

export interface AbrDecisionInput {
  /** Variants sorted by ascending bandwidth. */
  variants: readonly HlsVariant[];
  currentUri?: string;
  /** Seconds of media buffered ahead of the playhead. */
  buffer: number;
  /** Estimated download throughput in bits/second. */
  throughput: number;
  live: boolean;
  liveBufferTarget: number;
  lowBuffer: number;
  highBuffer: number;
}

/**
 * Choose the next variant, or null to stay. Moves at most one step per call so
 * a transient buffer spike cannot jump across the whole ladder.
 */
export function chooseAbrVariant(input: AbrDecisionInput): HlsVariant | null {
  const { variants, currentUri } = input;
  if (variants.length < 2) return null;
  const index = variants.findIndex((variant) => variant.uri === currentUri);
  if (index < 0) return null;

  const high = input.live
    ? Math.min(input.highBuffer, Math.max(4, input.liveBufferTarget * 2))
    : input.highBuffer;

  if (input.buffer < input.lowBuffer && index > 0) {
    const current = variants[index];
    if (!input.throughput || input.throughput < current.bandwidth * 1.1) {
      return variants[index - 1];
    }
  }

  if (input.buffer > high && index < variants.length - 1) {
    const next = variants[index + 1];
    if (!input.throughput || input.throughput > next.bandwidth * 1.25) return next;
  }
  return null;
}

/** Normalize an HLS CODECS attribute to a switchable video codec family. */
export function videoCodecFamily(codecs?: string): string | null {
  const first = codecs?.split(',')[0]?.trim().toLowerCase();
  if (!first) return null;
  if (first.startsWith('avc1') || first.startsWith('avc3')) return 'avc';
  if (first.startsWith('hvc1') || first.startsWith('hev1')) return 'hevc';
  return first.split('.')[0];
}
