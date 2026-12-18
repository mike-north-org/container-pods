import { describe, expect, it } from 'vitest';
import { validateBarePath } from '../../src/bare/path.js';

describe('bare node paths', () => {
  it.each(['', 'relative', '-option', '/tmp/../escape', '/tmp/./pod', '/tmp/has\0nul'])(
    'rejects unsafe path %j',
    (path) => {
      expect(() => {
        validateBarePath(path);
      }).toThrow(TypeError);
    },
  );

  it('accepts an absolute path containing spaces', () => {
    expect(() => {
      validateBarePath('/tmp/a folder');
    }).not.toThrow();
  });
});
