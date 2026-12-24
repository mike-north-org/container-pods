/** The guide must identify the public errors a lookup caller can catch. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('LXD guide error contracts', () => {
  it('documents ambient lookup catches and lifecycle boundaries', () => {
    const guide = readFileSync('docs/lxd-driver.md', 'utf8');
    const ambient = guide.split('### Ambient CLI connection')[1] ?? '';
    expect(ambient).toContain('LxdAmbientInstanceNotFoundError');
    expect(ambient).toContain('LxdAmbientWrongInstanceTypeError');
    expect(ambient).toContain('instanceof LxdAmbientInstanceNotFoundError');
    expect(ambient).toContain('forceRemove');
  });
});
