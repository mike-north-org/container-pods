import { expect, it } from 'vitest';
import { LxdAmbientUnsupportedError } from '../../src/index.js';

it('exposes the refused operation and stable reason', () => {
  const error = new LxdAmbientUnsupportedError('samples', 'project-unsafe-query');
  expect(error).toBeInstanceOf(Error);
  expect(error).toMatchObject({
    name: 'LxdAmbientUnsupportedError',
    operation: 'samples',
    reason: 'project-unsafe-query',
  });
});
