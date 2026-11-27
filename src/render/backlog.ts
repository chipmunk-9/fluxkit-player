/**
 * Live backlog resynchronisation for the software renderer.
 *
 * A software decoder that cannot keep up falls further and further behind the
 * live edge. Decoding every stale frame only makes it worse, so the player
 * periodically resumes at the next keyframe instead. Frame-level skipping is
 * not possible in H.264/H.265: inter-frame prediction requires the whole GOP.
 */

/** One decodable access unit with a presentation timestamp. */
export interface TimedAccessUnit {
  ptsUs: number;
  keyframe: boolean;
}

export interface LiveResyncPlan {
  /** Number of leading access units to discard. */
  cut: number;
  /** No usable keyframe is buffered; drop non-keyframes until the next one. */
  awaitingKeyframe: boolean;
}

/**
 * Choose where to resume after falling behind.
 *
 * Keyframes up to `tolerance` seconds before `now` are kept so they can be
 * presented immediately; older GOPs are dropped. When no keyframe is available
 * the caller should discard everything and wait for the next keyframe.
 */
export function planLiveResync<T extends TimedAccessUnit>(
  items: readonly T[],
  nowSeconds: number,
  tolerance = 0.2,
): LiveResyncPlan {
  if (items.length === 0) return { cut: 0, awaitingKeyframe: false };

  const threshold = nowSeconds - tolerance;
  if (items[0].ptsUs / 1e6 >= threshold) return { cut: 0, awaitingKeyframe: false };

  for (let i = 0; i < items.length; i++) {
    if (items[i].keyframe && items[i].ptsUs / 1e6 >= threshold) {
      return { cut: i, awaitingKeyframe: false };
    }
  }

  return { cut: items.length, awaitingKeyframe: true };
}
