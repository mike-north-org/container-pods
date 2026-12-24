/**
 * The executor is the only route to the node. Exercise its byte boundary without a daemon.
 * @see https://docs.python.org/3/using/cmdline.html#isolated-mode
 * @see https://github.com/moby/moby/blob/v27.5.1/api/swagger.yaml
 */
import { expect, it, vi } from 'vitest';

import { dispatch } from '../../src/docker/transport.js';
import { inspectDockerNode } from '../../src/docker/inspect.js';
import type { ExecRequest, ExecResult } from '../../src/exec.js';

const options = {
  python: '/tools/python3',
  socket: '/run/selected engine.sock',
  stateDirectory: '/data/state',
  timeoutMs: 5000,
};

const observation = {
  python: '3.10.0',
  host: 'Darwin',
  architecture: 'arm64',
  controllers: null,
  state: { kind: 'directory', owned: true, mode: 0o700 },
  engine: {
    status: 'observed',
    id: 'engine-a',
    version: '27.5.1',
    minimumApi: '1.24',
    maximumApi: '1.47',
    os: 'linux',
    architecture: 'aarch64',
    cgroupVersion: '2',
    cgroupDriver: 'systemd',
    runtime: 'runc',
    runcCommit: null,
    securityOptions: ['name=seccomp,profile=builtin'],
    cpuShares: null,
    memoryLimit: true,
    swapLimit: false,
  },
};

/** Control messages have an exact four-byte big-endian byte count, excluding itself. */
function receipt(value: unknown): ExecResult {
  const body = Buffer.from(JSON.stringify({ protocol: 1, result: value }));
  const stdoutBytes = Buffer.alloc(body.length + 4);
  stdoutBytes.writeUInt32BE(body.length);
  body.copy(stdoutBytes, 4);
  return { stdoutBytes, stdout: '', stderr: '', signal: null, exitCode: 0 };
}

it('sends a single isolated, bounded read with all caller data in stdin', async () => {
  const calls: ExecRequest[] = [];
  const result = await inspectDockerNode({
    ...options,
    exec: (request) => {
      calls.push(request);
      return Promise.resolve(receipt(observation));
    },
  });
  expect(result).toEqual(observation);
  expect(calls).toHaveLength(1);
  const call = calls[0];
  expect(call).toMatchObject({
    command: options.python,
    env: { LC_ALL: 'C', PATH: '/usr/bin:/bin' },
    cwd: '/',
    captureOutputBytes: true,
    killSignal: 'SIGKILL',
    killProcessGroup: true,
  });
  expect(call?.signal).toBeInstanceOf(AbortSignal);
  expect(Object.keys(call?.env ?? {}).sort()).toEqual(['LC_ALL', 'PATH']);
  expect(call?.args?.slice(0, 4)).toEqual(['-I', '-S', '-B', '-c']);
  expect(call?.args).toHaveLength(6);
  expect(call?.args?.[4]).not.toContain(options.socket);
  if (!(call?.stdin instanceof Uint8Array)) throw new Error('Expected binary frame');
  const frame = Buffer.from(call.stdin);
  expect(frame.readUInt32BE()).toBe(frame.length - 4);
  expect(JSON.parse(frame.subarray(4).toString())).toEqual({
    protocol: 1,
    operation: 'inspect',
    socket: options.socket,
    stateDirectory: options.stateDirectory,
    timeoutMs: options.timeoutMs,
  });
});

it.each([
  { python: 'python' },
  { socket: 'tcp://example.test' },
  { socket: '/a/../socket' },
  { socket: '/a\0b' },
  { socket: '/a\nb' },
  { socket: '/bad\ud800' },
  { stateDirectory: '/' },
  { stateDirectory: '/data/./state' },
  { timeoutMs: 0 },
  { timeoutMs: 1.5 },
  { timeoutMs: 2 ** 31 },
])('refuses invalid operands before dispatch %j', async (bad) => {
  const exec = vi.fn();
  await expect(inspectDockerNode({ ...options, ...bad, exec })).rejects.toThrow(TypeError);
  expect(exec).not.toHaveBeenCalled();
});

it('does not invoke getters or proxy traps to construct a request', async () => {
  const read = vi.fn(() => options.socket);
  const input = {
    ...options,
    exec: vi.fn(),
    get socket() {
      return read();
    },
  };
  await expect(inspectDockerNode(input)).rejects.toThrow(TypeError);
  await expect(inspectDockerNode(new Proxy(input, { get: read }))).rejects.toThrow(TypeError);
  expect(read).not.toHaveBeenCalled();
  expect(input.exec).not.toHaveBeenCalled();
});

it('retains old interpreter and access diagnostics without claiming support', async () => {
  for (const report of [
    { python: '3.9.25', status: 'unsupported-python' },
    {
      ...observation,
      engine: { status: 'unavailable', stage: 'info', reason: 'http', httpStatus: 403 },
    },
  ]) {
    expect(
      await inspectDockerNode({ ...options, exec: () => Promise.resolve(receipt(report)) }),
    ).toEqual(report);
  }
});

it('rejects ambiguous control fields and never borrows a missing observation from a prototype', async () => {
  const bytes = Buffer.from(receipt(observation).stdoutBytes ?? []);
  const repeated = Buffer.from(
    bytes.subarray(4).toString().replace('"protocol":1', '"protocol":2,"protocol":1'),
  );
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(repeated.length);
  const missing = receipt({ ...observation, engine: { ...observation.engine, id: undefined } });
  const prototype = Object.prototype;
  const prior = Object.getOwnPropertyDescriptor(prototype, 'id');
  try {
    Object.defineProperty(prototype, 'id', {
      configurable: true,
      writable: true,
      value: 'unrelated',
    });
    for (const response of [
      missing,
      { ...missing, stdoutBytes: Buffer.concat([prefix, repeated]) },
    ]) {
      await expect(
        inspectDockerNode({ ...options, exec: () => Promise.resolve(response) }),
      ).rejects.toThrow('receipt');
    }
  } finally {
    if (prior) {
      Object.defineProperty(prototype, 'id', prior);
    } else {
      Reflect.deleteProperty(prototype, 'id');
    }
  }
});

it('rejects incomplete, inconsistent or malformed receipts without leaking output', async () => {
  const ok = receipt(observation);
  const bytes = Buffer.from(ok.stdoutBytes ?? []);
  const wrongVersion = Buffer.from(bytes);
  wrongVersion[wrongVersion.indexOf('"protocol":1') + 11] = 50;
  for (const reply of [
    { ...ok, exitCode: 1 },
    { ...ok, signal: 'SIGTERM' as const },
    { ...ok, stdoutBytes: undefined },
    { ...ok, stdoutBytes: bytes.subarray(1) },
    { ...ok, stdoutBytes: bytes.subarray(0, -1) },
    { ...ok, stdoutBytes: Buffer.concat([bytes, bytes]) },
    { ...ok, stdoutBytes: wrongVersion },
    receipt(null),
    receipt({ ...observation, state: { kind: 'directory' } }),
    receipt({ ...observation, python: '3.9.25' }),
    receipt({ status: 'unsupported-python', python: '3.10.0' }),
    receipt({ ...observation, engine: { ...observation.engine, id: '' } }),
    receipt({ ...observation, engine: { ...observation.engine, memoryLimit: 'false' } }),
    receipt({ ...observation, engine: { ...observation.engine, minimumApi: '1.48' } }),
  ]) {
    const exec = vi.fn(() => Promise.resolve({ ...reply, stderr: 'private details' }));
    await expect(inspectDockerNode({ ...options, exec })).rejects.toMatchObject({
      name: 'DockerTransportError',
      message: 'Docker node transport failed or returned an invalid receipt',
    });
    expect(exec).toHaveBeenCalledTimes(1);
  }
});

it('does not replay or surface executor exception text after a lost reply', async () => {
  const exec = vi.fn().mockRejectedValue(new Error('private details'));
  await expect(inspectDockerNode({ ...options, exec })).rejects.toMatchObject({
    name: 'DockerTransportError',
    message: 'Docker node transport failed or returned an invalid receipt',
  });
  expect(exec).toHaveBeenCalledTimes(1);
});
it('settles independently of an executor ignoring cancellation', async () => {
  let signal: AbortSignal | undefined;
  await expect(
    inspectDockerNode({
      ...options,
      timeoutMs: 25,
      exec: (r) => {
        signal = r.signal;
        return new Promise(() => {});
      },
    }),
  ).rejects.toThrow();
  expect(signal?.aborted).toBe(true);
});
it('limits control frames in both directions', async () => {
  const exec = vi.fn(() =>
    Promise.resolve(receipt({ ...observation, extra: 'x'.repeat(4200000) })),
  );
  await expect(
    inspectDockerNode({ ...options, exec, stateDirectory: '/' + 'a'.repeat(4200000) }),
  ).rejects.toThrow();
  expect(exec).not.toHaveBeenCalled();
  await expect(inspectDockerNode({ ...options, exec })).rejects.toThrow();
});
it('keeps connection authority out of wider dispatch requests', async () => {
  const request = {
    operation: 'inspect' as const,
    stateDirectory: options.stateDirectory,
    protocol: 2,
    socket: '/other',
    timeoutMs: 1,
  };
  await dispatch(
    {
      ...options,
      exec: (call) => {
        if (!(call.stdin instanceof Uint8Array)) throw Error('Expected frame');
        expect(JSON.parse(Buffer.from(call.stdin).subarray(4).toString())).toEqual({
          operation: 'inspect',
          stateDirectory: options.stateDirectory,
          protocol: 1,
          socket: options.socket,
          timeoutMs: options.timeoutMs,
        });
        return Promise.resolve(receipt(observation));
      },
    },
    request,
  );
});
it('rejects a settled success after the monotonic budget before timers run', async () => {
  const result = receipt(observation);
  await expect(
    dispatch(
      {
        ...options,
        timeoutMs: 10,
        exec: () => {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
          return Promise.resolve(result);
        },
      },
      { operation: 'inspect', stateDirectory: options.stateDirectory },
    ),
  ).rejects.toThrow('Docker node transport');
});
