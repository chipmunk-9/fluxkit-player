import { describe, expect, it } from 'vitest';
import { resolveOptions } from '../src/config';

describe('resolveOptions', () => {
  it('keeps first-frame preview disabled by default', () => {
    expect(resolveOptions().previewFirstFrame).toBe(false);
  });

  it('enables first-frame preview when requested', () => {
    expect(resolveOptions({ previewFirstFrame: true }).previewFirstFrame).toBe(true);
  });
});
