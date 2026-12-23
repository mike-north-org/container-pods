/** Creation must carry configuration in the only mutating request. */
import { expect, it } from 'vitest';
import { createLxdDriver, LxdCreateIndeterminateError } from '../../src/lxd-driver.js';
import type { ExecRequest } from '../../src/exec.js';
import { LxdCreateIndeterminateError as RootError } from '../../src/index.js';
import { StartRefusedError } from '../../src/pod-driver.js';

it('does not annotate a caller-owned typed error from a creation config getter', async () => {
  const cause = new StartRefusedError('caller');
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: () => Promise.reject(new Error('unexpected')),
  });
  const options = {
    get config(): Readonly<Record<string, string>> {
      throw cause;
    },
  };
  await expect(driver.create('image', 'pod', options)).rejects.toMatchObject({
    outcome: 'not-applied',
    cause,
  });
  expect('outcome' in cause).toBe(false);
});
import { MutationError } from '../../src/mutation-error.js';

it.each(['create', 'launch'] as const)(
  'classifies pre-dispatch cancellation for %s independently',
  async (operation) => {
    const controller = new AbortController();
    const reason = new MutationError('failed', 'previous call');
    controller.abort(reason);
    let calls = 0;
    const driver = createLxdDriver({
      project: 'default',
      canStart: () => true,
      exec: () => {
        calls++;
        return Promise.reject(new Error('unexpected'));
      },
    });
    await expect(
      driver[operation]('image', 'pod', { signal: controller.signal }),
    ).rejects.toMatchObject({ outcome: 'not-applied', cause: reason });
    expect(reason.outcome).toBe('failed');
    expect(calls).toBe(0);
  },
);

it('keeps executor rejection as cause without composing its diagnostic', async () => {
  const cause = new Error('provider denied secret-value');
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: () => Promise.reject(cause),
  });
  const error: unknown = await driver
    .create('image', 'pod', { config: { 'user.token': 'secret-value' } })
    .catch((failure: unknown) => failure);
  expect(error).toBeInstanceOf(Error);
  expect(String(error)).not.toContain('secret-value');
  expect((error as Error).cause).toBe(cause);
  expect(cause.message).toBe('provider denied secret-value');
});

it('retains an unrenderable create rejection without losing uncertainty', async () => {
  const cause = new Error();
  Object.defineProperty(cause, 'message', {
    get: () => {
      throw new Error('cannot render');
    },
  });
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: () => {
      return Promise.reject(cause);
    },
  });
  await expect(driver.create('image', 'pod')).rejects.toMatchObject({
    outcome: 'indeterminate',
    cause,
  });
});

it('classifies a create rejection whose message is not a string', async () => {
  const cause = new Error();
  Object.defineProperty(cause, 'message', { value: Object.create(null) });
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: () => Promise.reject(cause),
  });
  await expect(
    driver.create('image', 'pod', { config: { 'user.key': 'secret' } }),
  ).rejects.toMatchObject({ outcome: 'indeterminate', name: 'LxdCreateIndeterminateError' });
});

it('does not inherit an outcome from a config getter before creation', async () => {
  const reason = new MutationError('failed', 'unrelated failure');
  let calls = 0;
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: () => {
      calls++;
      return Promise.reject(new Error('unexpected'));
    },
  });
  const options = {
    get config(): Readonly<Record<string, string>> {
      throw reason;
    },
  };
  await expect(driver.create('image', 'pod', options)).rejects.toMatchObject({
    outcome: 'not-applied',
    cause: reason,
  });
  expect(reason.outcome).toBe('failed');
  expect(calls).toBe(0);
});

it.each(['create', 'launch'] as const)(
  'classifies a failing signal getter before %s dispatch',
  async (operation) => {
    const reason = new MutationError('failed', 'previous operation');
    let calls = 0;
    const driver = createLxdDriver({
      project: 'default',
      canStart: () => true,
      exec: () => {
        calls++;
        return Promise.reject(new Error('unexpected'));
      },
    });
    const options = {
      get signal(): AbortSignal {
        throw reason;
      },
    };
    await expect(driver[operation]('image', 'pod', options)).rejects.toMatchObject({
      outcome: 'not-applied',
      cause: reason,
    });
    expect(reason.outcome).toBe('failed');
    expect(calls).toBe(0);
  },
);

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
  const error: unknown = await driver
    .create('image', 'pod', { config })
    .catch((caught: unknown) => caught);
  expect(error).toMatchObject({
    outcome: 'not-applied',
    cause: expect.any(TypeError) as TypeError,
  });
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
  const invalid: unknown = await driver
    .launch('image', 'pod', { config: { bad: 2 } as unknown as Record<string, string> })
    .catch((error: unknown) => error);
  expect(invalid).toMatchObject({
    outcome: 'not-applied',
    cause: expect.any(TypeError) as TypeError,
  });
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
  ).rejects.not.toThrow('secret');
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
