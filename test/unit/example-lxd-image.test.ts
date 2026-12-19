/** An example image must resolve to an existing local fingerprint. */
import { expect, it } from 'vitest';
import { localImageFingerprint } from '../../examples/lxd.js';

it('resolves an exact alias or fingerprint and refuses missing or ambiguous input', () => {
  const images = [{ fingerprint: 'a'.repeat(64), aliases: [{ name: 'dev' }] }];
  expect(localImageFingerprint(images, 'dev')).toBe('a'.repeat(64));
  expect(localImageFingerprint(images, 'a'.repeat(64))).toBe('a'.repeat(64));
  expect(() => localImageFingerprint(images, 'missing')).toThrow();
  expect(() => localImageFingerprint([...images, images[0]], 'dev')).toThrow();
});
