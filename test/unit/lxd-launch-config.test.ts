/** Creation must carry configuration in the only mutating request. */
import { expect, it } from 'vitest';
import { createLxdDriver, LxdCreateIndeterminateError } from '../../src/lxd-driver.js';
import type { ExecRequest } from '../../src/exec.js';
import { LxdCreateIndeterminateError as RootError } from '../../src/index.js';

it('preserves non-enumerable entries and escapes YAML line separators', async () => {
  let input = '';
  const driver = createLxdDriver({
    project: 'scope',
    canStart: () => true,
    exec: (request) => {
      input = String(request.stdin);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    },
  });
  const config = { 'user.marker': 'left\u007f\u0080\u009f\ufffe\uffff\u0085right\u2028end\u2029' };
  Object.defineProperty(config, 'user.marker', { enumerable: false });
  await driver.create('image', 'pod', { config });
  expect(input).not.toMatch(/[\u007f-\u009f\ufffe\uffff\u2028\u2029]/u);
  expect((JSON.parse(input) as { config: Record<string, string> }).config['user.marker']).toBe(
    config['user.marker'],
  );
});

it.each([
  { 'user.marker': '' },
  { 'image.os': 'value' },
  { 'volatile.base_image': 'value' },
  { 'volatile.uuid.generation': 'value' },
  { 'limits.cpu': '2' },
  { 'user.marker': '\ud800' },
  { 'user.\u0000marker': 'value' },
  { 'user.marker': 'a\u0000b' },
])('rejects unpersistable config before dispatch', async (config) => {
  let calls = 0;
  const driver = createLxdDriver({
    project: 'scope',
    canStart: () => true,
    exec: () => {
      calls++;
      return Promise.reject(new Error('unexpected'));
    },
  });
  await expect(driver.create('image', 'pod', { config })).rejects.toBeInstanceOf(TypeError);
  expect(calls).toBe(0);
});

it('uses the original cancellation signal throughout the fence', async () => {
  const first = new AbortController();
  const second = new AbortController();
  const options = { signal: first.signal };
  let calls = 0;
  const driver = createLxdDriver({
    project: 'scope',
    canStart: () => {
      options.signal = second.signal;
      first.abort();
      return true;
    },
    exec: () => {
      calls++;
      return Promise.reject(new Error('unexpected'));
    },
  });
  await expect(driver.launch('image', 'pod', options)).rejects.toMatchObject({
    outcome: 'not-applied',
    cause: first.signal.reason as unknown,
  });
  expect(calls).toBe(0);
});

it('reports a nonzero launch after a simulated creation as indeterminate', async () => {
  const calls: ExecRequest[] = [];
  let committed: unknown;
  const driver = createLxdDriver({
    project: 'scope',
    canStart: () => true,
    exec: (request) => {
      calls.push(request);
      committed = JSON.parse(String(request.stdin));
      return Promise.resolve({ exitCode: 1, signal: null, stdout: '', stderr: 'start failed' });
    },
  });
  await expect(
    driver.launch('image', 'pod', { config: { 'user.marker': 'value' } }),
  ).rejects.toBeInstanceOf(LxdCreateIndeterminateError);
  expect(committed).toEqual({ config: { 'user.marker': 'value' } });
  expect(calls).toHaveLength(1);
  expect(calls[0]?.args).toContain('launch');
});

it('exports the indeterminate error at the package root', () => {
  expect(RootError).toBe(LxdCreateIndeterminateError);
});

it('validates config before the fence and never exposes input in failures', async () => {
  let fences = 0;
  let calls = 0;
  const driver = createLxdDriver({
    project: 'scope',
    canStart: () => {
      fences++;
      return false;
    },
    exec: () => {
      calls++;
      return Promise.reject(new Error('secret'));
    },
  });
  await expect(
    driver.launch('image', 'pod', { config: { bad: 2 } as unknown as Record<string, string> }),
  ).rejects.toBeInstanceOf(TypeError);
  expect(fences).toBe(0);
  await expect(
    driver.launch('image', 'pod', { config: { 'user.key': 'secret' } }),
  ).rejects.toMatchObject({ name: 'StartRefusedError' });
  expect(calls).toBe(0);
  const failure = createLxdDriver({
    project: 'scope',
    canStart: () => true,
    exec: () => Promise.reject(new Error('secret')),
  });
  await expect(
    failure.create('image', 'pod', { config: { 'user.key': 'secret' } }),
  ).rejects.toThrow('secret');
});

it.each(['create', 'launch'] as const)(
  'sends literal config with %s and retains uncertainty',
  async (operation) => {
    const calls: ExecRequest[] = [];
    let committed: unknown;
    const driver = createLxdDriver({
      project: 'scope',
      canStart: () => true,
      exec: (request) => {
        calls.push(request);
        committed = JSON.parse(String(request.stdin));
        return Promise.reject(new Error('reply lost'));
      },
    });
    const config = { 'user.marker': 'a=b\n[yes]: true' };
    await expect(driver[operation]('images:example', 'pod', { config })).rejects.toBeInstanceOf(
      LxdCreateIndeterminateError,
    );
    expect(committed).toEqual({ config });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toContain('scope');
    expect(calls[0]?.args).toContain('images:example');
  },
);

it('honors cancellation during the fence before dispatch', async () => {
  const controller = new AbortController();
  let calls = 0;
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => {
      controller.abort();
      return true;
    },
    exec: () => {
      calls++;
      return Promise.reject(new Error('unexpected'));
    },
  });
  await expect(driver.launch('image', 'pod', { signal: controller.signal })).rejects.toMatchObject({
    outcome: 'not-applied',
    cause: controller.signal.reason as unknown,
  });
  expect(calls).toBe(0);
});

it('snapshots before the fence and refuses cancellation before dispatch', async () => {
  const calls: ExecRequest[] = [];
  const config = { 'user.marker': 'before' };
  const controller = new AbortController();
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => {
      config['user.marker'] = 'after';
      return true;
    },
    exec: (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    },
  });
  await driver.launch('image', 'pod', { config });
  expect(JSON.parse(String(calls[0]?.stdin))).toEqual({ config: { 'user.marker': 'before' } });
  controller.abort();
  await expect(
    driver.create('image', 'other', { signal: controller.signal }),
  ).rejects.toBeDefined();
  expect(calls).toHaveLength(1);
});
