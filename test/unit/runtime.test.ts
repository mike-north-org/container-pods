/** Runtime lifecycle must not reconcile containers or leave stream reads pending. */
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { strict as assert } from 'node:assert';
import { createNodeRuntime, RuntimeStoppedError } from '../../src/runtime.js';
import { encodeStream } from '../../src/wire.js';
import { createNodeRuntime as exportedRuntime } from '../../src/index.js';
import type { RuntimeReport } from '../../src/index.js';

/** Callers can use schema metadata and exact counters without type assertions. */
function reading(report: RuntimeReport): string | null | undefined {
  return report.values[0]?.raw;
}

describe('node runtime lifecycle', () => {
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
    const driver = { reachable: () => Promise.resolve(true) };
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
    expect(await runtime.observeReachability((provider) => provider.reachable())).toEqual({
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
      fail: vi.fn(() => Promise.reject(failure)),
    };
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
    const call = runtime.withDriver((provider) => provider.list());
    const failed = await runtime.withDriver((provider) => provider.fail());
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
    expect(source).not.toMatch(
      /(?:from\s*|import\s*\()\s*['"]node:(?:net|child_process|fs)(?:\/[^'"]*)?['"]/u,
    );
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
