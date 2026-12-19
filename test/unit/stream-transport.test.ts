/** Verify the fixture stops observation while callbacks are in flight. */
import { expect, it } from 'vitest';
import { stream } from '../stream-transport.js';

/** Bound synchronization failures so cleanup can release any outstanding callback. */
async function within<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for ${label}`));
        }, 2000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

it.each(['abort', 'shared abort', 'sink'] as const)(
  'settles pending callbacks before %s rejection',
  async (mode) => {
    const controller = new AbortController();
    if (mode === 'shared abort') {
      controller.signal.addEventListener('abort', (event) => {
        event.stopImmediatePropagation();
      });
    }
    const failure = new Error('observation stopped');
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let observed = () => {};
    const ready = new Promise<void>((resolve) => {
      observed = resolve;
    });
    let rejected = () => {};
    const sinkRejected = new Promise<void>((resolve) => {
      rejected = resolve;
    });
    let calls = 0;
    const run = stream(
      {
        command: process.execPath,
        args: [
          '-e',
          "setTimeout(() => process.stdout.write('x'), 100); setInterval(() => process.stderr.write('y'), 10); setTimeout(() => process.exit(0), 500)",
        ],
        signal: controller.signal,
      },
      async (channel) => {
        calls++;
        if (channel === 'stdout') {
          observed();
          await gate;
        } else if (mode === 'sink') {
          await ready;
          rejected();
          throw failure;
        }
      },
    );
    const outcome = run.then(
      () => undefined,
      (error: unknown) => error,
    );
    try {
      await within(ready, 'stdout callback');
      if (mode !== 'sink') controller.abort(failure);
      else await within(sinkRejected, 'sink rejection');
      const before = calls;
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      expect(calls).toBe(before);
      let settled = false;
      void outcome.then(() => {
        settled = true;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
      release();
      expect(await within(outcome, 'transport outcome')).toBe(failure);
    } finally {
      release();
      controller.abort(new Error('test cleanup'));
    }
  },
);
