/** Runtime lifecycle must not reconcile containers or leave stream reads pending. */
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { strict as assert } from 'node:assert';
import { getEventListeners } from 'node:events';
import { createNodeRuntime, RuntimeStoppedError } from '../../src/runtime.js';
import { createLxdDriver } from '../../src/lxd-driver.js';
import { encodeStream } from '../../collector/fixtures/wire.js';
import { createNodeRuntime as exportedRuntime } from '../../src/index.js';
import type { RuntimeReport } from '../../src/index.js';

/** Callers can use schema metadata and exact counters without type assertions. */
function reading(report: RuntimeReport): string | null | undefined {
  return report.values[0]?.raw;
}

/** Recognize direct imports of privileged Node modules in every supported import form. */
const privilegedImport =
  /(?:from\s*|import\s*(?:\(\s*)?|require\s*\(\s*)['"](?:node:)?(?:net|child_process|fs)(?:\/[^'"]*)?['"]/u;

describe('node runtime lifecycle', () => {
  it('releases queued reports and the delivered baseline after stop', () => {
    const directory = mkdtempSync(join(tmpdir(), 'runtime-release-'));
    try {
      writeFileSync(join(directory, 'package.json'), '{"type":"module"}');
      for (const name of ['runtime', 'wire']) {
        const source = readFileSync(new URL(`../../src/${name}.ts`, import.meta.url), 'utf8');
        const output = ts.transpileModule(source, {
          compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
        });
        writeFileSync(join(directory, `${name}.js`), output.outputText);
      }
      const fixture = JSON.parse(
        readFileSync(new URL('../../collector/fixtures/wire.json', import.meta.url), 'utf8'),
      ) as { valid: { hex: string }[] };
      const first = fixture.valid[0];
      assert(first);
      const runtimeUrl = pathToFileURL(join(directory, 'runtime.js')).href;
      const script = `
        import { createNodeRuntime } from ${JSON.stringify(runtimeUrl)};
        const bytes = Buffer.from(${JSON.stringify(first.hex)}, 'hex');
        const entries = [];
        const original = Array.prototype.push;
        Array.prototype.push = function (...items) {
          for (const item of items) if (item && item.report && item.position) {
            original.call(entries, new WeakRef(item), new WeakRef(item.position));
          }
          return original.apply(this, items);
        };
        const runtime = createNodeRuntime({
          driver: {}, capacity: 2,
          connect: () => Promise.resolve({ async *[Symbol.asyncIterator]() { yield bytes; }, close() {} }),
          delay: signal => new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })),
        });
        while (entries.length < 4) await new Promise(resolve => setImmediate(resolve));
        Array.prototype.push = original;
        await runtime.next();
        await runtime.stop();
        for (let i = 0; i < 20; i++) { await new Promise(resolve => setImmediate(resolve)); global.gc(); }
        if (entries.some(reference => reference.deref() !== undefined)) throw new Error('retained report entry');
      `;
      expect(() =>
        execFileSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', script], {
          encoding: 'utf8',
          timeout: 10000,
        }),
      ).not.toThrow();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  it('waits for event callbacks before retrying a failed decoder', async () => {
    const fixture = JSON.parse(
      readFileSync(new URL('../../collector/fixtures/wire.json', import.meta.url), 'utf8'),
    ) as { valid: { hex: string }[] };
    const first = fixture.valid[0];
    assert(first);
    const source = Buffer.from(first.hex, 'hex');
    const helloLength = 6 + source.readUInt32LE(2);
    const bytes = Buffer.concat([source.subarray(0, helloLength), Buffer.from([2, 1, 0, 0, 0, 0])]);
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let observed!: () => void;
    const seen = new Promise<void>((resolve) => {
      observed = resolve;
    });
    const runtime = createNodeRuntime({
      driver: {},
      capacity: 1,
      connect: () => {
        calls++;
        return Promise.resolve({
          async *[Symbol.asyncIterator]() {
            await Promise.resolve();
            yield bytes;
          },
          close() {},
        });
      },
      delay: () => Promise.resolve(),
      onEvent: () => {
        observed();
        return gate;
      },
    });
    await seen;
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    const attempts = calls;
    await runtime.stop();
    release();
    expect(attempts).toBe(1);
    expect(runtime.health().lastError).toMatchObject({ message: 'unknown version' });
  });
  it('bounds asynchronous event callbacks and lets stop interrupt their wait', async () => {
    const bytes = encodeStream(
      [
        { kind: 'hello', host: 'n', timeline: 't', oldest: '0', newest: '0', opening: 'cold' },
        { kind: 'end', reason: 'shutdown' },
      ],
      { request: null, position: null },
    );
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let observed!: () => void;
    const eventSeen = new Promise<void>((resolve) => {
      observed = resolve;
    });
    const runtime = createNodeRuntime({
      driver: {},
      capacity: 1,
      connect: () => {
        calls++;
        return Promise.resolve({
          async *[Symbol.asyncIterator]() {
            await Promise.resolve();
            yield bytes;
          },
          close() {},
        });
      },
      delay: () => Promise.resolve(),
      onEvent: () => {
        observed();
        return gate;
      },
    });
    await eventSeen;
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    const callsBeforeStop = calls;
    await runtime.stop();
    release();
    expect(callsBeforeStop).toBe(1);
  });
  it('allows host timers to stop a stream of immediately available empty chunks', async () => {
    let reads = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runtime = createNodeRuntime({
      driver: {},
      capacity: 1,
      connect: () =>
        Promise.resolve({
          async *[Symbol.asyncIterator]() {
            while (reads < 10000) {
              reads++;
              await Promise.resolve();
              yield new Uint8Array();
            }
            await gate;
          },
          close() {
            release();
          },
        }),
      delay: () => Promise.resolve(),
    });
    await new Promise<void>((resolve) =>
      setTimeout(() => {
        void runtime.stop().then(resolve);
      }, 0),
    );
    expect(reads).toBeLessThan(10000);
  });
  it('does not retain attempt cancellation listeners after caller cleanup', async () => {
    const signals: AbortSignal[] = [];
    let ready!: () => void;
    const reached = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const runtime = createNodeRuntime({
      driver: {},
      capacity: 1,
      connect: async (_request, signal) => {
        signals.push(signal);
        const listener = (): void => {};
        signal.addEventListener('abort', listener);
        try {
          if (signals.length === 5) {
            ready();
            await new Promise<void>((resolve) => {
              signal.addEventListener(
                'abort',
                () => {
                  resolve();
                },
                { once: true },
              );
            });
          }
          throw new Error('offline');
        } finally {
          signal.removeEventListener('abort', listener);
        }
      },
      delay: () => Promise.resolve(),
    });
    await reached;
    for (const signal of signals.slice(0, 4))
      expect(getEventListeners(signal, 'abort')).toHaveLength(0);
    await runtime.stop();
    const last = signals[4];
    assert(last);
    expect(getEventListeners(last, 'abort')).toHaveLength(0);
  });
  it('lets a host timer stop a large coalesced collector read', async () => {
    const series = [
      { id: 'x', subject: 's', field: 'x', kind: 'counter', unit: 'n', scale: 1 },
    ] as const;
    const frames: Parameters<typeof encodeStream>[0][number][] = [
      { kind: 'hello', host: 'n', timeline: 't', oldest: '0', newest: '0', opening: 'cold' },
      { kind: 'schema', revision: '1', series },
      {
        kind: 'checkpoint',
        revision: '1',
        seq: '0',
        wall: '0',
        boot: '0',
        breaks: [false],
        values: ['0'],
      },
      { kind: 'replay-end', seq: '0' },
    ];
    for (let seq = 1; seq <= 20000; seq++)
      frames.push({ kind: 'tick', revision: '1', seq: String(seq), elapsed: '1', values: ['1'] });
    const bytes = encodeStream(frames, { request: null, position: null });
    const runtime = createNodeRuntime({
      driver: {},
      capacity: 1,
      connect: () =>
        Promise.resolve({
          async *[Symbol.asyncIterator]() {
            await Promise.resolve();
            yield bytes;
          },
          close() {},
        }),
      delay: () => Promise.resolve(),
    });
    await new Promise<void>((resolve) =>
      setTimeout(() => {
        void runtime.stop().then(resolve);
      }, 0),
    );
    expect(runtime.health().drops).toBeLessThan(20000);
  });
  it('does not emit later events from a chunk after stop is requested by a callback', async () => {
    const bytes = encodeStream(
      [
        { kind: 'hello', host: 'n', timeline: 't', oldest: '0', newest: '0', opening: 'cold' },
        { kind: 'end', reason: 'shutdown' },
      ],
      { request: null, position: null },
    );
    const events: string[] = [];
    let stopping: Promise<void> | undefined;
    const runtime = createNodeRuntime({
      driver: {},
      capacity: 1,
      connect: () =>
        Promise.resolve({
          async *[Symbol.asyncIterator]() {
            await Promise.resolve();
            yield bytes;
          },
          close() {},
        }),
      delay: () => Promise.resolve(),
      onEvent: (event) => {
        events.push(event.kind);
        if (event.kind === 'timeline') stopping = runtime.stop();
      },
    });
    await vi.waitFor(() => {
      expect(stopping).toBeDefined();
    });
    await stopping;
    expect(events).toEqual(['timeline']);
  });
  it('contains rejected cancellation cleanup in an isolated process', () => {
    const directory = mkdtempSync(join(tmpdir(), 'runtime-cancel-'));
    try {
      writeFileSync(join(directory, 'package.json'), '{"type":"module"}');
      for (const name of ['runtime', 'wire']) {
        const source = readFileSync(new URL(`../../src/${name}.ts`, import.meta.url), 'utf8');
        const output = ts.transpileModule(source, {
          compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
        });
        writeFileSync(join(directory, `${name}.js`), output.outputText);
      }
      const runtimeUrl = pathToFileURL(join(directory, 'runtime.js')).href;
      const script = `
        import { createNodeRuntime } from ${JSON.stringify(runtimeUrl)};
        const failure = new Error('cleanup failed');
        let ready;
        const entered = new Promise(resolve => { ready = resolve; });
        const runtime = createNodeRuntime({
          driver: {}, capacity: 1,
          connect: (_request, signal, register) => {
            register(async () => { await new Promise(resolve => setImmediate(resolve)); throw failure; });
            ready();
            return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
          },
          delay: async () => {},
        });
        await entered;
        await runtime.stop();
        if (runtime.health().lastError !== failure) throw new Error('missing cleanup failure');
        await new Promise(resolve => setImmediate(resolve));
      `;
      expect(() =>
        execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' }),
      ).not.toThrow();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  it('records synchronous and asynchronous event callback failures', async () => {
    const bytes = encodeStream(
      [
        { kind: 'hello', host: 'n', timeline: 't', oldest: '0', newest: '0', opening: 'cold' },
        { kind: 'end', reason: 'shutdown' },
      ],
      { request: null, position: null },
    );
    const syncError = new Error('synchronous callback failed');
    const asyncError = new Error('asynchronous callback failed');
    const runtime = createNodeRuntime({
      driver: {},
      capacity: 1,
      connect: () =>
        Promise.resolve({
          async *[Symbol.asyncIterator]() {
            await Promise.resolve();
            yield bytes;
          },
          close() {},
        }),
      delay: (signal) =>
        new Promise<void>((resolve) => {
          signal.addEventListener(
            'abort',
            () => {
              resolve();
            },
            { once: true },
          );
        }),
      onEvent: (event) => {
        if (event.kind === 'timeline') throw syncError;
        return Promise.reject(asyncError);
      },
    });
    try {
      await vi.waitFor(() => {
        expect(runtime.health().lastError).toBe(asyncError);
      });
    } finally {
      await runtime.stop();
    }
  });
  it('observes the collector gap independently of its subsequent sample', async () => {
    const series = [
      { id: 'x', subject: 's', field: 'x', kind: 'counter', unit: 'n', scale: 1 },
    ] as const;
    const opening = { request: null, position: null };
    const start = encodeStream(
      [
        { kind: 'hello', host: 'n', timeline: 't', oldest: '4', newest: '4', opening: 'cold' },
        { kind: 'schema', revision: '1', series },
        {
          kind: 'checkpoint',
          revision: '1',
          seq: '4',
          wall: '0',
          boot: '0',
          breaks: [false],
          values: ['1'],
        },
        { kind: 'replay-end', seq: '4' },
      ],
      opening,
    );
    const request = { timeline: 't', seq: '4', revision: '1' };
    const gap = encodeStream(
      [
        { kind: 'hello', host: 'n', timeline: 't', oldest: '9', newest: '9', opening: 'cold' },
        { kind: 'gap', first: '5', last: '8' },
        { kind: 'schema', revision: '1', series },
        {
          kind: 'checkpoint',
          revision: '1',
          seq: '9',
          wall: '0',
          boot: '0',
          breaks: [false],
          values: ['2'],
        },
        { kind: 'replay-end', seq: '9' },
        { kind: 'end', reason: 'shutdown' },
      ],
      { request, position: null },
    );
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const events: unknown[] = [];
    let calls = 0;
    const runtime = createNodeRuntime({
      driver: {},
      capacity: 2,
      connect: (_request, signal) => {
        calls++;
        if (calls > 2)
          return new Promise((_resolve, reject) => {
            signal.addEventListener(
              'abort',
              () => {
                reject(new Error('aborted'));
              },
              { once: true },
            );
          });
        const current = calls;
        return Promise.resolve({
          async *[Symbol.asyncIterator]() {
            yield current === 1 ? start : gap;
            if (current === 1) await gate;
          },
          close() {
            release();
          },
        });
      },
      delay: () => Promise.resolve(),
      onEvent: (event) => {
        events.push(event);
      },
    });
    try {
      expect((await runtime.next()).seq).toBe('4');
      release();
      await vi.waitFor(() => {
        expect(events).toContainEqual({ kind: 'gap', timeline: 't', first: '5', last: '8' });
      });
      expect((await runtime.next()).seq).toBe('9');
    } finally {
      await runtime.stop();
    }
  });
  it('observes a changed timeline and terminal frame without a sample', async () => {
    const opening = { request: null, position: null };
    const first = encodeStream(
      [
        { kind: 'hello', host: 'n', timeline: 'a', oldest: '0', newest: '0', opening: 'cold' },
        { kind: 'end', reason: 'timeline-changed' },
      ],
      opening,
    );
    const second = encodeStream(
      [
        { kind: 'hello', host: 'n', timeline: 'b', oldest: '0', newest: '0', opening: 'cold' },
        { kind: 'end', reason: 'shutdown' },
      ],
      opening,
    );
    const events: unknown[] = [];
    let calls = 0;
    const runtime = createNodeRuntime({
      driver: {},
      capacity: 1,
      connect: (_request, signal) => {
        calls++;
        if (calls > 2)
          return new Promise((_resolve, reject) => {
            signal.addEventListener(
              'abort',
              () => {
                reject(new Error('aborted'));
              },
              { once: true },
            );
          });
        const bytes = calls === 1 ? first : second;
        return Promise.resolve({
          async *[Symbol.asyncIterator]() {
            await Promise.resolve();
            yield bytes;
          },
          close() {},
        });
      },
      delay: () => Promise.resolve(),
      onEvent: (event: unknown) => {
        events.push(event);
      },
    });
    try {
      await vi.waitFor(() => {
        expect(events).toContainEqual({ kind: 'end', timeline: 'b', reason: 'shutdown' });
      });
      expect(events).toContainEqual({ kind: 'timeline', previous: 'a', timeline: 'b' });
      expect(events).toContainEqual({ kind: 'end', timeline: 'a', reason: 'timeline-changed' });
    } finally {
      await runtime.stop();
    }
  });
  it('awaits and records failures from caller-owned cancellation cleanup', async () => {
    const failure = new Error('cleanup failed');
    let ready!: () => void;
    const entered = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const runtime = createNodeRuntime({
      driver: {},
      capacity: 1,
      connect: (_request, signal, registerCleanup: (cleanup: () => Promise<void>) => void) => {
        registerCleanup(async () => {
          await Promise.resolve();
          throw failure;
        });
        ready();
        return new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              reject(new Error('aborted'));
            },
            { once: true },
          );
        });
      },
      delay: () => Promise.resolve(),
    });
    await entered;
    await runtime.stop();
    expect(runtime.health().lastError).toBe(failure);
  });
  it('uses a fresh cancellation signal for every completed connection attempt', async () => {
    const signals: AbortSignal[] = [];
    let notify!: () => void;
    const reached = new Promise<void>((resolve) => {
      notify = resolve;
    });
    const runtime = createNodeRuntime({
      driver: {},
      capacity: 1,
      connect: (_request, signal) => {
        signals.push(signal);
        signal.addEventListener('abort', () => {}, { once: true });
        if (signals.length === 4) {
          notify();
          return new Promise((_resolve, reject) => {
            signal.addEventListener(
              'abort',
              () => {
                reject(new Error('aborted'));
              },
              { once: true },
            );
          });
        }
        return Promise.reject(new Error('offline'));
      },
      delay: () => Promise.resolve(),
    });
    await reached;
    expect(new Set(signals).size).toBe(4);
    await runtime.stop();
    expect(signals.slice(0, 3).every((signal) => !signal.aborted)).toBe(true);
    expect(signals[3]?.aborted).toBe(true);
  });
  it('bounds concurrent pending reads and driver operations', async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const runtime = createNodeRuntime({
      driver: { list: () => gate },
      capacity: 1,
      connect: (_request, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              reject(new Error('aborted'));
            },
            { once: true },
          );
        }),
      delay: () => Promise.resolve(),
    });
    const read = runtime.next();
    const excessRead = runtime.next().then(
      () => 'accepted',
      () => 'rejected',
    );
    const work = runtime.withDriver((driver) => driver.list());
    const excessWork = runtime
      .withDriver((driver) => driver.list())
      .then(
        () => 'accepted',
        () => 'rejected',
      );
    const outcome = await Promise.race([
      Promise.all([excessRead, excessWork]),
      new Promise<string[]>((resolve) =>
        setImmediate(() => {
          resolve(['pending']);
        }),
      ),
    ]);
    finish();
    await work;
    await runtime.stop();
    await expect(read).rejects.toBeInstanceOf(RuntimeStoppedError);
    expect(outcome).toEqual(['rejected', 'rejected']);
  });
  it.each([false, true])(
    'preserves replay order when reading during reconnect: %s',
    async (readDuringReconnect) => {
      const series = [
        { id: 'c', subject: 's', field: 'c', kind: 'counter', unit: 'n', scale: 1 },
      ] as const;
      const opening = { request: null, position: null };
      const frames = [
        { kind: 'hello', host: 'n', timeline: 't', oldest: '0', newest: '0', opening: 'cold' },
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
        { kind: 'replay-end', seq: '0' },
        ...[1, 2, 3].map((seq) => ({
          kind: 'tick' as const,
          revision: '1',
          seq: String(seq),
          elapsed: '1',
          values: ['1'],
        })),
      ] as const;
      const first = encodeStream(frames, opening);
      let split = 0;
      for (let i = 0; i < 4; i++) split += 6 + first.readUInt32LE(split + 2);
      const request = { timeline: 't', seq: '0', revision: '1' };
      const position = { ...request, series, values: ['1'] };
      const replay = encodeStream(
        [
          { kind: 'hello', host: 'n', timeline: 't', oldest: '0', newest: '3', opening: 'warm' },
          ...frames.slice(4),
          { kind: 'replay-end', seq: '3' },
        ],
        { request, position },
      );
      let proceed!: () => void;
      const gate = new Promise<void>((resolve) => {
        proceed = resolve;
      });
      let releaseSecond!: () => void;
      const secondGate = new Promise<void>((resolve) => {
        releaseSecond = resolve;
      });
      let replayProcessed!: () => void;
      const replayReady = new Promise<void>((resolve) => {
        replayProcessed = resolve;
      });
      const requests: string[] = [];
      let allowReplay!: () => void;
      const replayGate = new Promise<void>((resolve) => {
        allowReplay = resolve;
      });
      const runtime = createNodeRuntime({
        driver: {},
        capacity: 2,
        connect: (bytes, signal) => {
          requests.push(Buffer.from(bytes).toString());
          const current = requests.length;
          if (current === 3)
            return new Promise((_resolve, reject) => {
              signal.addEventListener(
                'abort',
                () => {
                  reject(new Error('aborted'));
                },
                { once: true },
              );
            });
          return Promise.resolve({
            async *[Symbol.asyncIterator]() {
              if (current === 1) {
                yield first.subarray(0, split);
                await gate;
                yield first.subarray(split);
              } else {
                await replayGate;
                yield replay;
                replayProcessed();
                await secondGate;
              }
            },
            close() {
              if (current === 1) proceed();
              else releaseSecond();
            },
          });
        },
        delay: () => Promise.resolve(),
      });
      try {
        expect((await runtime.next()).seq).toBe('0');
        proceed();
        await vi.waitFor(() => {
          expect(requests.length).toBeGreaterThan(1);
        });
        if (readDuringReconnect) expect((await runtime.next()).seq).toBe('2');
        allowReplay();
        await replayReady;
        await vi.waitFor(() => {
          expect(runtime.health().drops).toBeGreaterThanOrEqual(1);
        });
        if (!readDuringReconnect) expect((await runtime.next()).seq).toBe('2');
        expect((await runtime.next()).seq).toBe('3');
        expect(runtime.health().drops).toBe(1);
        releaseSecond();
        await vi.waitFor(() => {
          expect(requests).toHaveLength(3);
        });
        expect(requests[2]).toBe('{"timeline":"t","seq":"3","revision":"1"}\n');
      } finally {
        allowReplay();
        await runtime.stop();
      }
    },
  );
  it('reports interrupted replay and resumes from a delivered checkpoint', async () => {
    const fixture = JSON.parse(
      readFileSync(new URL('../../collector/fixtures/wire.json', import.meta.url), 'utf8'),
    ) as { valid: { hex: string }[] };
    const first = fixture.valid[0];
    assert(first);
    const bytes = Buffer.from(first.hex, 'hex');
    let offset = 0;
    for (let i = 0; i < 3; i++) offset += 6 + bytes.readUInt32LE(offset + 2);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const requests: string[] = [];
    const runtime = createNodeRuntime({
      driver: {},
      capacity: 2,
      connect: (request, signal) => {
        requests.push(Buffer.from(request).toString());
        if (requests.length === 1)
          return Promise.resolve({
            async *[Symbol.asyncIterator]() {
              yield bytes.subarray(0, offset);
              await gate;
            },
            close() {
              release();
            },
          });
        return new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              reject(new Error('aborted'));
            },
            { once: true },
          );
        });
      },
      delay: () => Promise.resolve(),
    });
    try {
      expect(await runtime.next()).toMatchObject({ seq: '0' });
      release();
      await vi.waitFor(() => {
        expect(requests).toHaveLength(2);
      });
      expect(runtime.health().lastError).toMatchObject({ message: 'incomplete stream' });
      expect(requests[1]).toBe('{"timeline":"boot.epoch.0","seq":"0","revision":"1"}\n');
    } finally {
      await runtime.stop();
    }
  });
  it('closes a connection after a terminal frame even when its next read would hang', async () => {
    const fixture = JSON.parse(
      readFileSync(new URL('../../collector/fixtures/wire.json', import.meta.url), 'utf8'),
    ) as { valid: { hex: string }[] };
    const first = fixture.valid[0];
    assert(first);
    let closeCount = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runtime = createNodeRuntime({
      driver: {},
      capacity: 4,
      connect: () =>
        Promise.resolve({
          async *[Symbol.asyncIterator]() {
            yield Buffer.from(first.hex, 'hex');
            await gate;
          },
          close() {
            closeCount++;
            release();
          },
        }),
      delay: (signal) =>
        new Promise<void>((resolve) => {
          signal.addEventListener(
            'abort',
            () => {
              resolve();
            },
            { once: true },
          );
        }),
    });
    try {
      await vi.waitFor(() => {
        expect(closeCount).toBe(1);
      });
    } finally {
      await runtime.stop();
    }
  });
  it('restricts the LXD capability to lifecycle, settings and inventory', async () => {
    const exec = vi.fn(() => Promise.reject(new Error('unexpected command')));
    const driver = createLxdDriver({ exec, project: 'test', canStart: () => true });
    const runtime = createNodeRuntime({
      driver,
      capacity: 1,
      connect: (_request, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              reject(new Error('aborted'));
            },
            { once: true },
          );
        }),
      delay: () => Promise.resolve(),
    });
    const result = await runtime.withDriver((capability) =>
      Promise.resolve({
        samples: 'samples' in capability,
        exec: 'exec' in capability,
        list: typeof capability.list,
      }),
    );
    expect(result).toEqual({ ok: true, value: { samples: false, exec: false, list: 'function' } });
    expect(exec).not.toHaveBeenCalled();
    await runtime.stop();
  });
  it('keeps the report capacity supplied at construction when options are mutated', async () => {
    const fixture = JSON.parse(
      readFileSync(new URL('../../collector/fixtures/wire.json', import.meta.url), 'utf8'),
    ) as { valid: { hex: string }[] };
    const first = fixture.valid[0];
    assert(first);
    let completed!: () => void;
    const finished = new Promise<void>((resolve) => {
      completed = resolve;
    });
    const options = {
      driver: {},
      capacity: 2,
      connect: () =>
        Promise.resolve({
          async *[Symbol.asyncIterator]() {
            await Promise.resolve();
            try {
              yield Buffer.from(first.hex, 'hex');
            } finally {
              completed();
            }
          },
          close() {},
        }),
      delay: (signal: AbortSignal) =>
        new Promise<void>((resolve) => {
          signal.addEventListener(
            'abort',
            () => {
              resolve();
            },
            { once: true },
          );
        }),
    };
    const runtime = createNodeRuntime(options);
    options.capacity = 1;
    try {
      await finished;
      expect(runtime.health().drops).toBe(0);
      expect(await runtime.next()).toMatchObject({ seq: '0' });
      expect(await runtime.next()).toMatchObject({ seq: '1' });
    } finally {
      await runtime.stop();
    }
  });
  it('waits again after delay failure and permits timer-driven stop', async () => {
    let connects = 0;
    let delays = 0;
    const runtime = createNodeRuntime({
      driver: {},
      capacity: 1,
      connect: () => {
        connects++;
        return Promise.reject(new Error('offline'));
      },
      delay: () => {
        delays++;
        return Promise.reject(new Error('delay failed'));
      },
    });
    await vi.waitFor(() => {
      expect(delays).toBeGreaterThan(0);
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await runtime.stop();
    expect(connects).toBe(1);
    expect(delays).toBeGreaterThan(0);
  });
  it('yields a host turn between immediate connection failures', async () => {
    let attempts = 0;
    const runtime = createNodeRuntime({
      driver: {},
      capacity: 1,
      connect: (_request, signal) => {
        attempts++;
        if (attempts === 10000)
          return new Promise((_resolve, reject) => {
            signal.addEventListener(
              'abort',
              () => {
                reject(new Error('aborted'));
              },
              { once: true },
            );
          });
        return Promise.reject(new Error('unavailable'));
      },
      delay: () => Promise.resolve(),
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(attempts).toBeLessThan(10000);
    await runtime.stop();
  });
  it('closes the transport before waiting for iterator teardown after a decoder error', async () => {
    let release!: () => void;
    const closed = new Promise<void>((resolve) => {
      release = resolve;
    });
    let closes = 0;
    const runtime = createNodeRuntime({
      driver: {},
      capacity: 1,
      connect: () =>
        Promise.resolve({
          [Symbol.asyncIterator]() {
            return {
              next: () =>
                Promise.resolve({ done: false as const, value: Buffer.from([2, 1, 0, 0, 0, 0]) }),
              async return() {
                await closed;
                return { done: true as const, value: undefined };
              },
            };
          },
          close() {
            closes++;
            release();
          },
        }),
      delay: (signal) =>
        new Promise<void>((resolve) => {
          signal.addEventListener(
            'abort',
            () => {
              resolve();
            },
            { once: true },
          );
        }),
    });
    await vi.waitFor(() => {
      expect(runtime.health().lastError).toBeInstanceOf(Error);
    });
    expect(closes).toBe(1);
    await runtime.stop();
  });
  it('observes a pending read rejection while asynchronous stop is settling', async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', listener);
    let unblock!: () => void;
    const gate = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const runtime = createNodeRuntime({
      driver: {},
      capacity: 1,
      connect: () =>
        Promise.resolve({
          async *[Symbol.asyncIterator]() {
            await gate;
            yield* [];
          },
          async close() {
            await new Promise<void>((resolve) => setImmediate(resolve));
            unblock();
          },
        }),
      delay: () => Promise.resolve(),
    });
    await vi.waitFor(() => {
      expect(runtime.health().connected).toBe(true);
    });
    const read = runtime.next();
    await runtime.stop();
    await expect(read).rejects.toBeInstanceOf(RuntimeStoppedError);
    expect(unhandled).toEqual([]);
    process.off('unhandledRejection', listener);
  });
  it('waits for an asynchronous close and records its failure', async () => {
    const failure = new Error('close failed');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runtime = createNodeRuntime({
      driver: {},
      capacity: 1,
      connect: (_request, signal) =>
        Promise.resolve({
          async *[Symbol.asyncIterator]() {
            await new Promise<void>((resolve) => {
              signal.addEventListener(
                'abort',
                () => {
                  resolve();
                },
                { once: true },
              );
            });
            yield* [];
          },
          async close() {
            await gate;
            throw failure;
          },
        }),
      delay: () => Promise.resolve(),
    });
    await vi.waitFor(() => {
      expect(runtime.health().connected).toBe(true);
    });
    let stopped = false;
    const stopping = runtime.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(runtime.health().lastError).toBe(failure);
  });
  it('does not redeliver samples before a cold fallback cursor', async () => {
    const series = [
      { id: 'c', subject: 's', field: 'c', kind: 'counter', unit: 'count', scale: 1 },
    ] as const;
    const frames = [
      { kind: 'hello', host: 'n', timeline: 't', oldest: '0', newest: '1', opening: 'cold' },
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
      { kind: 'tick', revision: '1', seq: '1', elapsed: '1', values: ['1'] },
      { kind: 'replay-end', seq: '1' },
    ] as const;
    const first = encodeStream(frames, { request: null, position: null });
    const request = { timeline: 't', seq: '1', revision: '1' };
    const second = encodeStream(
      [
        ...frames.slice(0, 4),
        { kind: 'tick', revision: '1', seq: '2', elapsed: '1', values: ['1'] },
        { kind: 'replay-end', seq: '2' },
      ].map((frame, i) => (i === 0 ? { ...frame, newest: '2' } : frame)) as Parameters<
        typeof encodeStream
      >[0],
      { request, position: null },
    );
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const runtime = createNodeRuntime({
      driver: {},
      capacity: 8,
      connect: () => {
        const bytes = calls++ === 0 ? first : second;
        return Promise.resolve({
          async *[Symbol.asyncIterator]() {
            await Promise.resolve();
            yield bytes;
          },
          close() {},
        });
      },
      delay: async (signal) => {
        await gate;
        if (calls > 1 && !signal.aborted)
          await new Promise<void>((resolve) => {
            signal.addEventListener(
              'abort',
              () => {
                resolve();
              },
              { once: true },
            );
          });
      },
    });
    try {
      expect(await runtime.next()).toMatchObject({ seq: '0' });
      expect(await runtime.next()).toMatchObject({ seq: '1' });
      release();
      expect(await runtime.next()).toMatchObject({ seq: '2' });
    } finally {
      release();
      await runtime.stop();
    }
  });
  it('aborts a reconnect delay and leaves no timer or abort listener', async () => {
    vi.useFakeTimers();
    let activeListeners = 0;
    let waiting!: () => void;
    const entered = new Promise<void>((resolve) => {
      waiting = resolve;
    });
    const runtime = createNodeRuntime({
      driver: {},
      capacity: 1,
      connect: () => Promise.reject(new Error('offline')),
      delay: (signal) =>
        new Promise<void>((resolve) => {
          const finish = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', finish);
            activeListeners--;
            resolve();
          };
          const timer = setTimeout(finish, 5000);
          activeListeners++;
          signal.addEventListener('abort', finish, { once: true });
          waiting();
        }),
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      await entered;
      expect(vi.getTimerCount()).toBe(1);
      await runtime.stop();
      expect(vi.getTimerCount()).toBe(0);
      expect(activeListeners).toBe(0);
    } finally {
      await runtime.stop();
      vi.useRealTimers();
    }
  });
  it('resumes from the last delivered report after a partial frame', async () => {
    const series = [
      { id: 'c', subject: 's', field: 'count', kind: 'counter', unit: 'count', scale: 1 },
    ] as const;
    const opening = { request: null, position: null };
    const first = encodeStream(
      [
        { kind: 'hello', host: 'n', timeline: 't', oldest: '0', newest: '1', opening: 'cold' },
        { kind: 'schema', revision: '1', series },
        {
          kind: 'checkpoint',
          revision: '1',
          seq: '0',
          wall: '10',
          boot: '0',
          breaks: [false],
          values: ['7'],
        },
        { kind: 'tick', revision: '1', seq: '1', elapsed: '1', values: ['2'] },
        { kind: 'replay-end', seq: '1' },
      ],
      opening,
    );
    let offset = 0;
    for (let i = 0; i < 3; i++) offset += 6 + first.readUInt32LE(offset + 2);
    const request = { timeline: 't', seq: '0', revision: '1' };
    const second = encodeStream(
      [
        { kind: 'hello', host: 'n', timeline: 't', oldest: '0', newest: '1', opening: 'warm' },
        { kind: 'tick', revision: '1', seq: '1', elapsed: '1', values: ['2'] },
        { kind: 'replay-end', seq: '1' },
      ],
      { request, position: { ...request, series, values: ['7'] } },
    );
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const requests: string[] = [];
    const runtime = createNodeRuntime({
      driver: {},
      capacity: 4,
      connect: (bytes) => {
        requests.push(new TextDecoder().decode(bytes));
        const data = requests.length === 1 ? first.subarray(0, offset + 4) : second;
        return Promise.resolve({
          async *[Symbol.asyncIterator]() {
            await Promise.resolve();
            yield data;
          },
          close() {},
        });
      },
      delay: async (signal) => {
        await gate;
        if (requests.length > 1 && !signal.aborted)
          await new Promise<void>((resolve) => {
            signal.addEventListener(
              'abort',
              () => {
                resolve();
              },
              { once: true },
            );
          });
      },
    });
    try {
      expect(await runtime.next()).toMatchObject({ seq: '0', values: [{ raw: '7' }] });
      release();
      expect(await runtime.next()).toMatchObject({
        seq: '1',
        values: [{ raw: '9' }],
        replay: true,
      });
      expect(requests[1]).toBe('{"timeline":"t","seq":"0","revision":"1"}\n');
    } finally {
      release();
      await runtime.stop();
    }
  });
  it('does not duplicate queued samples when reconnect replays them', async () => {
    const series = [
      { id: 'c', subject: 's', field: 'count', kind: 'counter', unit: 'count', scale: 1 },
    ] as const;
    const first = encodeStream(
      [
        { kind: 'hello', host: 'n', timeline: 't', oldest: '0', newest: '1', opening: 'cold' },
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
        { kind: 'tick', revision: '1', seq: '1', elapsed: '1', values: ['1'] },
        { kind: 'replay-end', seq: '1' },
      ],
      { request: null, position: null },
    );
    const request = { timeline: 't', revision: '1', seq: '0' };
    const second = encodeStream(
      [
        { kind: 'hello', host: 'n', timeline: 't', oldest: '0', newest: '2', opening: 'warm' },
        { kind: 'tick', revision: '1', seq: '1', elapsed: '1', values: ['1'] },
        { kind: 'tick', revision: '1', seq: '2', elapsed: '1', values: ['1'] },
        { kind: 'replay-end', seq: '2' },
      ],
      { request, position: { ...request, series, values: ['1'] } },
    );
    let ready!: () => void;
    const waiting = new Promise<void>((resolve) => {
      ready = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const runtime = createNodeRuntime({
      driver: {},
      capacity: 8,
      connect: () => {
        const bytes = calls++ === 0 ? first : second;
        return Promise.resolve({
          async *[Symbol.asyncIterator]() {
            await Promise.resolve();
            yield bytes;
          },
          close() {},
        });
      },
      delay: async (signal) => {
        ready();
        await gate;
        if (calls > 1 && !signal.aborted)
          await new Promise<void>((resolve) => {
            signal.addEventListener(
              'abort',
              () => {
                resolve();
              },
              { once: true },
            );
          });
      },
    });
    try {
      await waiting;
      expect(await runtime.next()).toMatchObject({ seq: '0' });
      release();
      await vi.waitFor(() => {
        expect(calls).toBe(2);
      });
      expect(await runtime.next()).toMatchObject({ seq: '1' });
      expect(await runtime.next()).toMatchObject({ seq: '2' });
    } finally {
      release();
      await runtime.stop();
    }
  });
  it('records caller-directed reachability without inventing a probe', async () => {
    const driver = { list: () => Promise.resolve(true) };
    const runtime = createNodeRuntime({
      driver,
      capacity: 1,
      connect: (_request, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              reject(new Error('aborted'));
            },
            { once: true },
          );
        }),
      delay: () => Promise.resolve(),
    });
    expect(runtime.health().nodeReachable).toBeNull();
    expect(await runtime.observeReachability((provider) => provider.list())).toEqual({
      ok: true,
      value: true,
    });
    expect(runtime.health().nodeReachable).toBe(true);
    const error = new Error('probe failed');
    expect(await runtime.observeReachability(() => Promise.reject(error))).toEqual({
      ok: false,
      error,
    });
    expect(runtime.health().nodeReachable).toBeNull();
    await runtime.stop();
  });
  it('forwards explicit driver work, records errors, and waits for in-flight work', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const failure = new Error('driver failure');
    const driver = {
      list: vi.fn(async () => {
        await gate;
        return ['node'];
      }),
      get: vi.fn(() => Promise.reject(failure)),
    };
    const runtime = createNodeRuntime({
      driver,
      capacity: 2,
      connect: (_request, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              reject(new Error('aborted'));
            },
            { once: true },
          );
        }),
      delay: () => Promise.resolve(),
    });
    const call = runtime.withDriver((provider) => provider.list());
    const failed = await runtime.withDriver((provider) => provider.get());
    expect(failed).toEqual({ ok: false, error: failure });
    expect(runtime.health().lastError).toBe(failure);
    let stopped = false;
    const stopping = runtime.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    release();
    expect(await call).toEqual({ ok: true, value: ['node'] });
    await stopping;
    await expect(runtime.withDriver((provider) => provider.list())).rejects.toBeInstanceOf(
      RuntimeStoppedError,
    );
  });
  it('records connection errors and stops while waiting to reconnect', async () => {
    const failure = new Error('connection failed');
    const runtime = createNodeRuntime({
      driver: {},
      capacity: 1,
      connect: () => Promise.reject(failure),
      delay: (signal) =>
        new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else
            signal.addEventListener(
              'abort',
              () => {
                resolve();
              },
              { once: true },
            );
        }),
    });
    await vi.waitFor(() => {
      expect(runtime.health().lastError).toBe(failure);
    });
    expect(runtime.health().connected).toBe(false);
    const pending = runtime.next();
    await runtime.stop();
    await expect(pending).rejects.toBeInstanceOf(RuntimeStoppedError);
  });
  it('exports the runtime from the package entry point', () => {
    expect(exportedRuntime).toBe(createNodeRuntime);
  });
  it('reports a new timeline after a collector restart', async () => {
    const series = [
      {
        id: 'counter',
        subject: 'opaque',
        field: 'counter',
        kind: 'counter',
        unit: 'count',
        scale: 1,
      },
    ] as const;
    const make = (
      timeline: string,
      value: string,
      opening: {
        request: { timeline: string; seq: string; revision: string } | null;
        position: null;
      },
    ) =>
      encodeStream(
        [
          { kind: 'hello', host: 'node', timeline, oldest: '0', newest: '0', opening: 'cold' },
          { kind: 'schema', revision: '1', series },
          {
            kind: 'checkpoint',
            revision: '1',
            seq: '0',
            wall: '100',
            boot: '0',
            breaks: [false],
            values: [value],
          },
          { kind: 'replay-end', seq: '0' },
        ],
        opening,
      );
    const cursor = { timeline: 'old', seq: '0', revision: '1' };
    const streams = [
      make('old', '10', { request: null, position: null }),
      make('new', '1', { request: cursor, position: null }),
    ];
    let release!: () => void;
    const delivered = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const runtime = createNodeRuntime({
      driver: {},
      capacity: 4,
      connect: () => {
        const bytes = streams[calls++];
        assert(bytes);
        return Promise.resolve({
          async *[Symbol.asyncIterator]() {
            await Promise.resolve();
            yield bytes;
          },
          close() {},
        });
      },
      delay: async (signal) => {
        await delivered;
        if (calls > 1 && !signal.aborted)
          await new Promise<void>((resolve) => {
            signal.addEventListener(
              'abort',
              () => {
                resolve();
              },
              { once: true },
            );
          });
      },
    });
    try {
      expect(await runtime.next()).toMatchObject({ subject: 'opaque', timeline: 'old', seq: '0' });
      release();
      expect(await runtime.next()).toMatchObject({
        subject: 'opaque',
        timeline: 'new',
        seq: '0',
        values: [{ raw: '1' }],
      });
      expect(
        reading({
          subject: 's',
          timeline: 't',
          seq: '0',
          replay: false,
          complete: true,
          time: '0',
          values: [],
        }),
      ).toBeUndefined();
    } finally {
      release();
      await runtime.stop();
    }
  });
  it('does not import local sockets, subprocesses, or files', () => {
    const source = readFileSync(new URL('../../src/runtime.ts', import.meta.url), 'utf8');
    for (const statement of [
      "import 'node:fs'",
      "import x from 'node:net'",
      "import('node:child_process')",
      "require('fs/promises')",
      "export * from 'node:fs'",
    ])
      expect(statement).toMatch(privilegedImport);
    expect(source).not.toMatch(privilegedImport);
  });
  it('marks a subject incomplete when one of its series is absent', async () => {
    const series = [
      { id: 'a', subject: 'subject', field: 'a', kind: 'counter', unit: 'count', scale: 1 },
      { id: 'b', subject: 'subject', field: 'b', kind: 'gauge', unit: 'count', scale: 1 },
    ] as const;
    const bytes = encodeStream(
      [
        {
          kind: 'hello',
          host: 'node',
          timeline: 'generation',
          oldest: '0',
          newest: '0',
          opening: 'cold',
        },
        { kind: 'schema', revision: '1', series },
        {
          kind: 'checkpoint',
          revision: '1',
          seq: '0',
          wall: '100',
          boot: '10',
          breaks: [false, false],
          values: ['4', null],
        },
        { kind: 'replay-end', seq: '0' },
      ],
      { request: null, position: null },
    );
    const runtime = createNodeRuntime({
      driver: {},
      capacity: 1,
      connect: () =>
        Promise.resolve({
          async *[Symbol.asyncIterator]() {
            await Promise.resolve();
            yield bytes;
          },
          close() {},
        }),
      delay: (signal) =>
        new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else
            signal.addEventListener(
              'abort',
              () => {
                resolve();
              },
              { once: true },
            );
        }),
    });
    try {
      expect(await runtime.next()).toMatchObject({
        subject: 'subject',
        complete: false,
        values: [
          { id: 'a', field: 'a', raw: '4' },
          { id: 'b', field: 'b', raw: null },
        ],
      });
    } finally {
      await runtime.stop();
    }
  });
  it('requests a warm continuation from the last delivered sample', async () => {
    const fixture = JSON.parse(
      readFileSync(new URL('../../collector/fixtures/wire.json', import.meta.url), 'utf8'),
    ) as {
      valid: { hex: string; decoded: { kind: string; series?: unknown }[] }[];
    };
    const first = fixture.valid[0];
    assert(first);
    const schemaFrame = first.decoded.find((frame) => frame.kind === 'schema');
    assert(schemaFrame);
    const schema = schemaFrame.series;
    const request = { timeline: 'boot.epoch.0', seq: '1', revision: '1' };
    const position = { ...request, series: schema, values: ['117', '40'] };
    const continuation = encodeStream(
      [
        {
          kind: 'hello',
          host: 'nodea',
          timeline: request.timeline,
          oldest: '0',
          newest: '2',
          opening: 'warm',
        },
        { kind: 'tick', revision: '1', seq: '2', elapsed: '1000', values: ['1', '0'] },
        { kind: 'replay-end', seq: '2' },
      ],
      { request, position },
    );
    const requests: string[] = [];
    let release!: () => void;
    const delivered = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runtime = createNodeRuntime({
      driver: {},
      capacity: 4,
      connect: async (bytes) => {
        await Promise.resolve();
        requests.push(new TextDecoder().decode(bytes));
        const data = requests.length === 1 ? Buffer.from(first.hex, 'hex') : continuation;
        return {
          async *[Symbol.asyncIterator]() {
            await Promise.resolve();
            yield data;
          },
          close() {},
        };
      },
      delay: async (signal) => {
        await delivered;
        if (!signal.aborted && requests.length > 1)
          await new Promise<void>((resolve) => {
            signal.addEventListener(
              'abort',
              () => {
                resolve();
              },
              { once: true },
            );
          });
      },
    });
    try {
      await runtime.next();
      await runtime.next();
      release();
      await vi.waitFor(() => {
        expect(requests.length).toBeGreaterThan(1);
      });
      expect(requests[1]).toBe('{"timeline":"boot.epoch.0","seq":"1","revision":"1"}\n');
      expect(await runtime.next()).toMatchObject({ seq: '2', replay: true });
    } finally {
      release();
      await runtime.stop();
    }
  });
  it('reports dropped oldest samples to a slow consumer', async () => {
    const fixture = JSON.parse(
      readFileSync(new URL('../../collector/fixtures/wire.json', import.meta.url), 'utf8'),
    ) as { valid: { hex: string }[] };
    const first = fixture.valid[0];
    assert(first);
    const bytes = Buffer.from(first.hex, 'hex');
    const runtime = createNodeRuntime({
      driver: {},
      capacity: 1,
      connect: () =>
        Promise.resolve({
          async *[Symbol.asyncIterator]() {
            await Promise.resolve();
            yield bytes;
          },
          close() {},
        }),
      delay: (signal) =>
        new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else
            signal.addEventListener(
              'abort',
              () => {
                resolve();
              },
              { once: true },
            );
        }),
    });
    try {
      await vi.waitFor(() => {
        expect(runtime.health().drops).toBe(1);
      });
      expect(await runtime.next()).toMatchObject({ seq: '1' });
    } finally {
      await runtime.stop();
    }
  });
  it('delivers collector samples with their timeline and replay status', async () => {
    const fixture = JSON.parse(
      readFileSync(new URL('../../collector/fixtures/wire.json', import.meta.url), 'utf8'),
    ) as { valid: { hex: string }[] };
    const first = fixture.valid[0];
    assert(first);
    const bytes = Buffer.from(first.hex, 'hex');
    const runtime = createNodeRuntime({
      driver: {},
      capacity: 4,
      connect: () =>
        Promise.resolve({
          async *[Symbol.asyncIterator]() {
            await Promise.resolve();
            yield bytes;
          },
          close() {},
        }),
      delay: (signal) =>
        new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else
            signal.addEventListener(
              'abort',
              () => {
                resolve();
              },
              { once: true },
            );
        }),
    });
    try {
      expect(await runtime.next()).toMatchObject({
        subject: 'box',
        timeline: 'boot.epoch.0',
        seq: '0',
        replay: true,
        time: '1796860800000',
      });
      expect(await runtime.next()).toMatchObject({
        subject: 'box',
        timeline: 'boot.epoch.0',
        seq: '1',
        replay: false,
        time: '1796860801000',
      });
    } finally {
      await runtime.stop();
    }
  });
  it('does not call the driver and closes the stream on repeated stop', async () => {
    const driverCall = vi.fn();
    const driver = new Proxy({}, { get: () => driverCall });
    const close = vi.fn();
    const connect = vi.fn((_request: Uint8Array, signal: AbortSignal) =>
      Promise.resolve({
        async *[Symbol.asyncIterator](): AsyncGenerator<Uint8Array> {
          await new Promise<void>((resolve) => {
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
          yield* [];
        },
        close,
      }),
    );
    const runtime = createNodeRuntime({ driver, connect, capacity: 1, delay: async () => {} });
    await vi.waitFor(() => {
      expect(connect).toHaveBeenCalledOnce();
    });
    const pending = runtime.next();
    await Promise.all([runtime.stop(), runtime.stop()]);
    await expect(pending).rejects.toBeInstanceOf(RuntimeStoppedError);
    await expect(runtime.next()).rejects.toBeInstanceOf(RuntimeStoppedError);
    expect(close).toHaveBeenCalledOnce();
    expect(driverCall).not.toHaveBeenCalled();
    expect(runtime.health().running).toBe(false);
  });
});
