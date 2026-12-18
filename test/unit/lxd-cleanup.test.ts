import { expect, it } from 'vitest';
import { cleanupNames } from '../support/cleanup.js';

it('attempts every recorded name and aggregates failures', async () => {
  const visited: string[] = [];
  await expect(
    cleanupNames(['ctr-1', 'ctr-2', 'ctr-3'], (name) => {
      visited.push(name);
      if (name !== 'ctr-2') return Promise.reject(new Error(`failed ${name}`));
      return Promise.resolve();
    }),
  ).rejects.toMatchObject({ errors: [expect.any(Error), expect.any(Error)] });
  expect(visited).toEqual(['ctr-1', 'ctr-2', 'ctr-3']);
});
