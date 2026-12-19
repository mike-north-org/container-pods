/** Preparation must report creation and the independent read must match. */
import { expect, it } from 'vitest';
import { verifyProfile } from '../../examples/lxd.js';

it('requires an acknowledged creation and the requested configuration', () => {
  expect(() => {
    verifyProfile('created', { config: { 'environment.EXAMPLE': 'ready' } });
  }).not.toThrow();
  expect(() => {
    verifyProfile('present', { config: { 'environment.EXAMPLE': 'ready' } });
  }).toThrow();
  expect(() => {
    verifyProfile('created', { config: {} });
  }).toThrow();
});
