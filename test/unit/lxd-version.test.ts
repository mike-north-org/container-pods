/** Conditional writes require the server release that locks ETag checks. */
import { expect, it } from 'vitest';
import { supportsConditionalInstanceWrites } from '../../src/lxd/version.js';

it.each([
  ['5.0.2', false],
  ['5.0.3', true],
  ['5.0.13', true],
  ['5.17', false],
  ['5.18', true],
  ['5.21.11', true],
  ['6.0', true],
  ['unknown', false],
  ['5.18-rc1', false],
])('classifies LXD %s', (version, supported) => {
  expect(supportsConditionalInstanceWrites(version)).toBe(supported);
});
