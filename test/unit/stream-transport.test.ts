/** Verify the fixture stops observation while callbacks are in flight. */
import { expect, it } from 'vitest';
import { stream } from '../stream-transport.js';

it.each(['abort', 'sink'] as const)(
  'settles pending callbacks before %s rejection',
  async (mode) => {
    const controller = new AbortController();
    const failure = new Error('observation stopped');
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let observed = () => {};
    const ready = new Promise<void>((resolve) => {
      observed = resolve;
    });
    let calls = 0;
    const run = stream(
      {
        command: process.execPath,
        args: ['-e', "process.stdout.write('x'); setInterval(() => process.stderr.write('y'), 10)"],
        signal: controller.signal,
      },
      async (channel) => {
        calls++;
        if (channel === 'stdout') {
          observed();
          await gate;
        } else if (mode === 'sink') throw failure;
      },
    );
    const outcome = run.then(
      () => undefined,
      (error: unknown) => error,
    );
    await ready;
    if (mode === 'abort') controller.abort(failure);
    else await new Promise<void>((resolve) => setTimeout(resolve, 100));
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
    expect(await outcome).toBe(failure);
  },
);
