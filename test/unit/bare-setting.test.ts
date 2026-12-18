import { describe, expect, it } from 'vitest';
import { supportsBareSetting } from '../../src/bare/setting.js';

describe('bare setting admission', () => {
  it.each([-20, 0, 19])('accepts exact nice value %i', (value) => {
    expect(supportsBareSetting('linux', 'nice', value)).toBe(true);
    expect(supportsBareSetting('macos', 'nice', value)).toBe(true);
  });
  it.each([-21, 20, 1.5])('refuses unsupported nice value %s', (value) => {
    expect(supportsBareSetting('linux', 'nice', value)).toBe(false);
  });
  it('accepts the background mark only as a boolean on macOS', () => {
    expect(supportsBareSetting('macos', 'background', true)).toBe(true);
    expect(supportsBareSetting('macos', 'background', false)).toBe(true);
    expect(supportsBareSetting('linux', 'background', true)).toBe(false);
    expect(supportsBareSetting('macos', 'background', 1)).toBe(false);
    expect(supportsBareSetting('macos', 'unknown', true)).toBe(false);
  });
});
