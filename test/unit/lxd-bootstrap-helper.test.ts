/** Worker code is transported separately from the caller's private input. */
import { expect, it } from 'vitest';
import { buildBootstrapHelper } from '../../src/lxd/bootstrap-helper.js';

it('encodes a worker program in bounded shell-safe chunks', () => {
  const source = 'x'.repeat(100_000);
  const helper = buildBootstrapHelper(source);
  const chunks = helper.slice(2);
  expect(helper[0]).toBe('-e');
  expect(chunks.length).toBeGreaterThan(1);
  expect(chunks.every((chunk) => chunk.length <= 32_768)).toBe(true);
  expect(Buffer.from(chunks.join(''), 'base64').toString('utf8')).toBe(source);
});
