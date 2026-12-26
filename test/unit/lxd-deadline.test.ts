/** Deadline observation ends independently of the executor's eventual settlement. */
import { expect, it, vi } from 'vitest';
import { withLxdDeadline } from '../../src/lxd/deadline.js';
import { LxdOperationDeadlineError } from '../../src/lxd/deadline.js';

it('requires and exposes the outcome supplied to the public error constructor', () => {
  expect(new LxdOperationDeadlineError('observation', 'not-applied').outcome).toBe('not-applied');
});

it('does not invoke observation for an already aborted signal', async () => {
  const controller = new AbortController();
  const reason = new Error('cancelled');
  controller.abort(reason);
  const observe = vi.fn(() => Promise.resolve());
  await expect(withLxdDeadline(100, controller.signal, observe)).rejects.toBe(reason);
  expect(observe).not.toHaveBeenCalled();
});

it('consumes a rejection arriving after the deadline', async () => {
  vi.useFakeTimers();
  try {
    let rejectLate: (error: Error) => void = () => {};
    const result = withLxdDeadline(
      100,
      undefined,
      () =>
        new Promise((_resolve, reject) => {
          rejectLate = reject;
        }),
    );
    const caught = result.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(100);
    expect(await caught).toMatchObject({ message: 'LXD operation observation timed out' });
    rejectLate(new Error('late rejection'));
    vi.runAllTicks();
  } finally {
    vi.useRealTimers();
  }
});
