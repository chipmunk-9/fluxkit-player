import { useEffect, useRef } from 'react';
import type { CSSProperties } from 'react';
import { FluxKit, type FluxKitOptions } from 'fluxkit-player';

export interface FluxPlayerProps {
  src: string;
  /** Pass decoder/hls/softDecode etc. Keep the object stable (useMemo). */
  options?: FluxKitOptions;
  className?: string;
  style?: CSSProperties;
}

/**
 * Minimal React wrapper.
 *
 *   <FluxPlayer src="https://example.com/live/room1.flv" />
 */
export function FluxPlayer({ src, options, className, style }: FluxPlayerProps) {
  const stage = useRef<HTMLDivElement>(null);
  const player = useRef<FluxKit | null>(null);

  useEffect(() => {
    if (!stage.current) return;

    const instance = new FluxKit(stage.current, {
      autoplay: true,
      muted: true,
      ...options,
    });
    player.current = instance;

    instance.on('error', (err) => console.error('[fluxkit]', err));
    void instance.load(src).catch(console.error);

    return () => {
      instance.destroy();
      player.current = null;
    };
  }, [src]);

  return (
    <div
      ref={stage}
      className={className}
      style={{ width: '100%', aspectRatio: '16 / 9', background: '#000', ...style }}
    />
  );
}
