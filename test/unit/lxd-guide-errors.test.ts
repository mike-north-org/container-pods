/** The guide must identify the public errors a lookup caller can catch. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('LXD guide error contracts', () => {
  it('explains alias prefix matching and its whitespace and overlap limits', () => {
    const guide = readFileSync('docs/lxd-driver.md', 'utf8');
    expect(guide).toContain('splits alias keys on literal spaces');
    expect(guide).toContain('before a whitespace-bearing token');
    expect(guide).toContain('avoid overlapping keys');
  });
  it('documents ambient lookup catches and lifecycle boundaries', () => {
    const guide = readFileSync('docs/lxd-driver.md', 'utf8');
    const ambient = guide.split('### Ambient CLI connection')[1] ?? '';
    const lookup = guide.split('In scoped mode, `get(name)`')[1]?.split('\n\n')[0] ?? '';
    expect(lookup).toContain('`LxdWrongInstanceTypeError`');
    expect(lookup).toContain('`LxdInstanceNotFoundError`');
    expect(ambient).toContain('LxdAmbientInstanceNotFoundError');
    expect(ambient).toContain('LxdAmbientWrongInstanceTypeError');
    expect(ambient).toContain('instanceof LxdAmbientInstanceNotFoundError');
    expect(ambient).toContain(
      '`start`, `stop`, `forceStop`, `pause`, `restart`, `remove`, and `forceRemove`\n' +
        'throw that unsupported error when given an expected identity.',
    );
    expect(ambient).toContain(
      '`create`, `createWithOptions`, and `launch` raise `LxdCreateIndeterminateError`.',
    );
    expect(ambient).toContain('Other mutation failures carry classified outcomes');
  });
});
