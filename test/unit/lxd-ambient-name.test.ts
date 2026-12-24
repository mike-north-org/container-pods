import { expect, it } from 'vitest';
import { ambientExactNamePattern } from '../../src/lxd/ambient-name.js';

it('anchors and escapes every regular-expression metacharacter', () => {
  expect(ambientExactNamePattern('a.b[c]')).toBe('^a\\.b\\[c\\]$');
  expect(new RegExp(ambientExactNamePattern('a.b[c]')).test('aXbc')).toBe(false);
});
