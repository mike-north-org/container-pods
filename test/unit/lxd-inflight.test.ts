import { expect, it } from 'vitest';
import { CreationTracker } from '../support/cleanup.js';

it('waits for a create that settles after teardown starts', async () => {
  const tracker = new CreationTracker();
  let finish: (() => void) | undefined;
  const create = tracker.track(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  let settled = false;
  const waiting = tracker.settle().then(() => {
    settled = true;
  });
  await Promise.resolve();
  expect(settled).toBe(false);
  finish?.();
  await create;
  await waiting;
  expect(settled).toBe(true);
  expect(() => tracker.track(() => Promise.resolve())).toThrow();
});
