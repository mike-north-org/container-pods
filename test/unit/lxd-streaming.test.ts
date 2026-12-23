import { expect, it } from 'vitest';
import { createLxdDriver } from '../../src/lxd-driver.js';
import type { ExecRequest, StreamingExec } from '../../src/exec.js';

it('forwards binary input and streamed output through the scoped noninteractive command', async () => {
  let request: ExecRequest | undefined;
  const streamingExec: StreamingExec = async (value, sink) => {
    request = value;
    await sink('stdout', new Uint8Array([0, 255]));
    return { exitCode: 0, signal: null };
  };
  const driver = createLxdDriver({
    exec: () => Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' }),
    streamingExec,
    project: 'example',
    connection: { remote: 'node', endpoint: { kind: 'unix', socketPath: '/run/lxd/socket' } },
    canStart: () => true,
  });
  const chunks: Uint8Array[] = [];
  const bytes = new Uint8Array([255, 0]);
  await driver.execStream('guest', ['cat'], { stdin: bytes }, (_channel, chunk) => {
    chunks.push(chunk);
  });
  expect(request?.args).toEqual([
    'LXC_ALIASES=1',
    'lxc',
    '--project',
    'example',
    'exec',
    '--force-noninteractive',
    '--',
    'node:guest',
    'cat',
  ]);
  expect(request?.stdin).toBe(bytes);
  expect(chunks).toEqual([new Uint8Array([0, 255])]);
});

it('refuses streaming without a transport or sink before dispatch', async () => {
  let calls = 0;
  const driver = createLxdDriver({
    exec: () => {
      calls++;
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    },
    project: 'default',
    canStart: () => true,
  });
  await expect(driver.execStream('guest', ['cat'], {}, () => undefined)).rejects.toThrow();
  expect(calls).toBe(0);
});

it('refuses a missing sink before invoking a configured transport', async () => {
  let calls = 0;
  const driver = createLxdDriver({
    exec: () => Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' }),
    streamingExec: () => {
      calls++;
      return Promise.resolve({ exitCode: 0, signal: null });
    },
    project: 'default',
    canStart: () => true,
  });
  const untyped = driver.execStream.bind(driver) as unknown as (
    name: string,
    args: string[],
    options: object,
  ) => Promise<unknown>;
  await expect(untyped('guest', ['cat'], {})).rejects.toThrow();
  expect(calls).toBe(0);
});

it('passes cancellation and sink rejection to the streaming transport', async () => {
  const controller = new AbortController();
  const failure = new Error('sink failed');
  const streamingExec: StreamingExec = async (request, sink) => {
    expect(request.signal).toBe(controller.signal);
    await sink('stderr', new Uint8Array([1]));
    return { exitCode: 0, signal: null };
  };
  const driver = createLxdDriver({
    exec: () => Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' }),
    streamingExec,
    project: 'default',
    canStart: () => true,
  });
  await expect(
    driver.execStream('guest', ['cat'], { signal: controller.signal }, () => {
      throw failure;
    }),
  ).rejects.toBe(failure);
});

it('lets an awaited sink apply backpressure to the transport', async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const delivered: number[] = [];
  const streamingExec: StreamingExec = async (_request, sink) => {
    await sink('stdout', new Uint8Array([1]));
    await sink('stdout', new Uint8Array([2]));
    return { exitCode: 0, signal: null };
  };
  const driver = createLxdDriver({
    exec: () => Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' }),
    streamingExec,
    project: 'default',
    canStart: () => true,
  });
  const run = driver.execStream('guest', ['cat'], {}, async (_channel, bytes) => {
    delivered.push(bytes[0] as number);
    if (bytes[0] === 1) await gate;
  });
  let finished = false;
  void run.then(() => {
    finished = true;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(delivered).toEqual([1]);
  expect(finished).toBe(false);
  release();
  await run;
  expect(delivered).toEqual([1, 2]);
});
