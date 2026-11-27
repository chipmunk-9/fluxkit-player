import { describe, expect, it } from 'vitest';
import { planLiveResync, type TimedAccessUnit } from '../src/render/backlog';

const unit = (pts: number, keyframe = false): TimedAccessUnit => ({ ptsUs: pts * 1e6, keyframe });

describe('planLiveResync', () => {
  it('does nothing when the queue starts at the live edge', () => {
    expect(planLiveResync([unit(10), unit(10.04)], 10)).toEqual({ cut: 0, awaitingKeyframe: false });
  });

  it('does nothing for an empty queue', () => {
    expect(planLiveResync([], 10)).toEqual({ cut: 0, awaitingKeyframe: false });
  });

  it('keeps a keyframe just before now', () => {
    expect(planLiveResync([unit(9.9, true), unit(10)], 10)).toEqual({ cut: 0, awaitingKeyframe: false });
  });

  it('drops whole GOPs up to the next usable keyframe', () => {
    const items = [unit(8.0, true), unit(8.5), unit(9.0, true), unit(9.5), unit(10.0, true), unit(10.5)];
    expect(planLiveResync(items, 10)).toEqual({ cut: 4, awaitingKeyframe: false });
  });

  it('chooses the oldest keyframe at or after now', () => {
    const items = [unit(7.0, true), unit(8.0), unit(9.0, true), unit(10.0, true), unit(11.0, true)];
    expect(planLiveResync(items, 9.2)).toEqual({ cut: 2, awaitingKeyframe: false });
  });

  it('waits for a keyframe when none is buffered', () => {
    expect(planLiveResync([unit(5.0, true), unit(6.0), unit(7.0)], 10)).toEqual({
      cut: 3,
      awaitingKeyframe: true,
    });
  });

  it('honours a custom tolerance', () => {
    expect(planLiveResync([unit(9.0, true), unit(9.5)], 10, 1)).toEqual({
      cut: 0,
      awaitingKeyframe: false,
    });
  });
});
