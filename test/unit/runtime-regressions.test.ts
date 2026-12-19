/** Delivery remains bounded and ordered across iterator and connection lifetimes. */
import { expect, it, vi } from 'vitest';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { createNodeRuntime } from '../../src/runtime.js';
import { encodeStream } from '../../collector/fixtures/wire.js';

const series = [
  { id: 'c', subject: 's', field: 'c', kind: 'counter', unit: 'count', scale: 1 },
] as const;
/** Build a cold replay in one transport chunk. */
function stream(timeline: string, last: number) {
  return encodeStream(
    [
      { kind: 'hello', host: 'n', timeline, oldest: '0', newest: String(last), opening: 'cold' },
      { kind: 'schema', revision: '1', series },
      {
        kind: 'checkpoint',
        revision: '1',
        seq: '0',
        wall: '0',
        boot: '0',
        breaks: [false],
        values: ['1'],
      },
      ...Array.from({ length: last }, (_, i) => ({
        kind: 'tick' as const,
        revision: '1',
        seq: String(i + 1),
        elapsed: '1',
        values: ['1'],
      })),
      { kind: 'replay-end', seq: String(last) },
    ],
    { request: null, position: null },
  );
}
/** Wait for cancellation without keeping the runtime alive after stop. */
function untilAbort(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else
      signal.addEventListener(
        'abort',
        () => {
          resolve();
        },
        { once: true },
      );
  });
}

it('retains only bounded error text after a connector rejection and stop', async () => {
  const failure = new Error('x'.repeat(10000), { cause: new Uint8Array(1024 * 1024) });
  failure.name = 'n'.repeat(10000);
  const runtime = createNodeRuntime({
    capacity: 1,
    connect: () => Promise.reject(failure),
    delay: untilAbort,
  });
  await vi.waitFor(() => {
    expect(runtime.health().lastError).toBeDefined();
  });
  await runtime.stop();
  const summary = runtime.health().lastError as Record<string, unknown>;
  expect(summary).not.toBe(failure);
  expect(Object.keys(summary).sort()).toEqual(['message', 'name']);
  expect((summary['name'] as string).length).toBeLessThanOrEqual(1024);
  expect((summary['message'] as string).length).toBeLessThanOrEqual(1024);
});

it('reads an error message once before bounding it', async () => {
  const failure = new Error();
  let reads = 0;
  Object.defineProperty(failure, 'message', {
    get() {
      return ++reads === 1 ? 'first' : { slice: () => 'x'.repeat(1024 * 1024) };
    },
  });
  const runtime = createNodeRuntime({
    capacity: 1,
    connect: () => Promise.reject(failure),
    delay: untilAbort,
  });
  await vi.waitFor(() => {
    expect(runtime.health().lastError).toBeDefined();
  });
  await runtime.stop();
  expect(runtime.health().lastError).toEqual({ name: 'Error', message: 'first' });
  expect(reads).toBe(1);
});

it.each(['decode', 'value'] as const)(
  'releases a %s failure before waiting for iterator cleanup',
  async (source) => {
    setFlagsFromString('--expose_gc');
    const gc = runInNewContext('gc') as () => void;
    let reference!: WeakRef<ArrayBuffer>;
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const cleanup = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const runtime = createNodeRuntime({
      capacity: 1,
      connect: () =>
        Promise.resolve({
          [Symbol.asyncIterator]() {
            return {
              next() {
                if (source === 'value') {
                  return Promise.resolve({
                    done: false as const,
                    get value(): Uint8Array {
                      const buffer = new ArrayBuffer(8 * 1024 * 1024);
                      reference = new WeakRef(buffer);
                      throw new Error('value failed', { cause: buffer });
                    },
                  });
                }
                const buffer = new ArrayBuffer(8 * 1024 * 1024);
                reference = new WeakRef(buffer);
                class BadChunk extends Uint8Array {
                  override subarray(): Uint8Array<ArrayBuffer> {
                    throw new Error('decode failed', { cause: buffer });
                  }
                }
                return Promise.resolve({ done: false as const, value: new BadChunk(1) });
              },
              async return() {
                entered();
                await gate;
                return { done: true as const, value: undefined };
              },
            };
          },
          close() {},
        }),
      delay: untilAbort,
    });
    try {
      await cleanup;
      await new Promise<void>((resolve) => setImmediate(resolve));
      gc();
      expect(reference.deref()).toBeUndefined();
      expect(runtime.health().lastError).toEqual({ name: 'Error', message: `${source} failed` });
    } finally {
      release();
      await runtime.stop();
    }
  },
);

it('releases a decoded transport chunk before the next read', async () => {
  setFlagsFromString('--expose_gc');
  const gc = runInNewContext('gc') as () => void;
  let reference!: WeakRef<ArrayBuffer>;
  let reads = 0;
  let finish: ((value: IteratorResult<Uint8Array>) => void) | undefined;
  let atYield!: () => void;
  const yielded = new Promise<void>((resolve) => {
    atYield = resolve;
  });
  const runtime = createNodeRuntime({
    capacity: 1,
    connect: () =>
      Promise.resolve({
        [Symbol.asyncIterator]() {
          return {
            next() {
              if (reads++ === 0) {
                const buffer = new ArrayBuffer(8 * 1024 * 1024);
                reference = new WeakRef(buffer);
                setImmediate(atYield);
                return Promise.resolve({
                  done: false as const,
                  value: new Uint8Array(buffer, 0, 1),
                });
              }
              return new Promise<IteratorResult<Uint8Array>>((resolve) => {
                finish = resolve;
              });
            },
          };
        },
        close() {
          finish?.({ done: true, value: undefined });
        },
      }),
    delay: untilAbort,
  });
  try {
    await yielded;
    gc();
    expect(reference.deref() === undefined).toBe(true);
  } finally {
    await runtime.stop();
  }
});

it('settles repeated iterator controls immediately even with a pending read', async () => {
  const runtime = createNodeRuntime({
    capacity: 1,
    connect: async (_r, signal) => {
      await untilAbort(signal);
      throw new Error('closed');
    },
    delay: untilAbort,
  });
  const iterator = runtime[Symbol.asyncIterator]();
  const read = iterator.next();
  let pending = 0;
  for (let i = 0; i < 100000; i++) {
    pending++;
    const control = i % 2 ? iterator.throw(new Error('closed')) : iterator.return();
    void control.then(
      () => pending--,
      () => pending--,
    );
  }
  await new Promise<void>((resolve) => setImmediate(resolve));
  try {
    expect(pending).toBe(0);
    expect((await read).done).toBe(true);
  } finally {
    await runtime.stop();
    void read.catch(() => {});
  }
});

it('does not queue the same identity after A B A cold replays', async () => {
  let calls = 0;
  const runtime = createNodeRuntime({
    capacity: 3,
    connect: async () => {
      await Promise.resolve();
      const bytes = stream(['a', 'b', 'a'][calls++] ?? 'a', 0);
      return {
        async *[Symbol.asyncIterator]() {
          await Promise.resolve();
          yield bytes;
        },
        close() {},
      };
    },
    delay: async (signal) => {
      if (calls >= 3) await untilAbort(signal);
    },
  });
  try {
    await vi.waitFor(() => {
      expect(runtime.health().events.length).toBe(3);
    });
    const iterator = runtime[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toMatchObject({ timeline: 'a', seq: '0' });
    expect((await iterator.next()).value).toMatchObject({ timeline: 'b', seq: '0' });
    const extra = iterator.next();
    const result = await Promise.race([
      extra.then(() => 'report'),
      new Promise<string>((resolve) =>
        setImmediate(() => {
          resolve('waiting');
        }),
      ),
    ]);
    expect(result).toBe('waiting');
    await iterator.return();
  } finally {
    await runtime.stop();
  }
});

it('serves all admitted readers before filling the queue', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const runtime = createNodeRuntime({
    capacity: 2,
    connect: () =>
      Promise.resolve({
        async *[Symbol.asyncIterator]() {
          await gate;
          yield stream('a', 3);
        },
        close() {
          release();
        },
      }),
    delay: untilAbort,
  });
  try {
    const iterator = runtime[Symbol.asyncIterator]();
    const first = iterator.next();
    const second = iterator.next();
    release();
    expect((await first).value).toMatchObject({ seq: '0' });
    expect((await second).value).toMatchObject({ seq: '1' });
    expect((await iterator.next()).value).toMatchObject({ seq: '2' });
    expect((await iterator.next()).value).toMatchObject({ seq: '3' });
    expect(runtime.health().drops).toBe(0);
  } finally {
    await runtime.stop();
  }
});
