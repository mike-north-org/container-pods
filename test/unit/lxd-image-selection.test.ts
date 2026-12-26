/** Explicit connections must never fall back to another image remote. */
import { expect, it, vi } from 'vitest';
import { createLxdDriver, LxdCreateIndeterminateError } from '../../src/lxd-driver.js';
import { UnsupportedLxdVersionError } from '../../src/lxd/version.js';
import type { Exec, ExecRequest } from '../../src/exec.js';

const identity = {
  api_extensions: ['instance_create_start'],
  environment: { certificate_fingerprint: 'cert', server_name: 'selected', server_pid: 1 },
  auth: 'trusted',
  auth_user_name: 'user',
};
/** Identity reads precede image lookups and must agree across transports. */
function identityResponse(request: ExecRequest, extensions = identity.api_extensions) {
  const last = request.args?.at(-1);
  if (last === 'target:/1.0?project=chosen') return JSON.stringify(identity);
  if (last === 'http://lxd/1.0?project=chosen')
    return `HTTP/1.1 200 OK\r\n\r\n${JSON.stringify({ metadata: { ...identity, api_extensions: extensions } })}`;
  return undefined;
}

it('reports creation as indeterminate when its accepted operation remains running', async () => {
  vi.useFakeTimers();
  try {
    let writes = 0;
    const exec: Exec = (request) => {
      const observed = identityResponse(request);
      const path = request.args?.at(-1) ?? '';
      if (request.args?.includes('POST')) writes++;
      const body = path.includes('/images/aliases/')
        ? JSON.stringify({ metadata: { target: 'a'.repeat(64) } })
        : path.includes('/operations/')
          ? '{"metadata":{"status_code":103}}'
          : '{"type":"async","operation":"/1.0/operations/fixture"}';
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stderr: '',
        stdout: observed ?? `HTTP/1.1 200 OK\r\n\r\n${body}`,
      });
    };
    const driver = createLxdDriver({
      exec,
      project: 'chosen',
      canStart: () => true,
      operationTimeoutMs: 100,
      connection: { remote: 'target', endpoint: { kind: 'unix', socketPath: '/run/lxd/socket' } },
    });
    const result = driver.create('base', 'pod').catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1000);
    const failure = (await result) as Error & { outcome: string };
    expect(failure.constructor.name).toBe('LxdOperationDeadlineError');
    expect(failure.outcome).toBe('indeterminate');
    expect(writes).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});

it('retains the exact executor rejection after a creation deadline', async () => {
  const deadline = new AbortController();
  const reason = new Error('deadline');
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
  try {
    const exec: Exec = (request) => {
      const observed = identityResponse(request);
      if (observed !== undefined)
        return Promise.resolve({ exitCode: 0, signal: null, stdout: observed, stderr: '' });
      if (request.args?.at(-1)?.includes('/images/aliases/'))
        return Promise.resolve({
          exitCode: 0,
          signal: null,
          stdout: `HTTP/1.1 200 OK\r\n\r\n${JSON.stringify({ metadata: { target: 'a'.repeat(64) } })}`,
          stderr: '',
        });
      deadline.abort(reason);
      const rejection: unknown = request.signal?.reason;
      if (!(rejection instanceof Error)) throw Error('Expected deadline reason');
      return Promise.reject(rejection);
    };
    const driver = createLxdDriver({
      exec,
      project: 'chosen',
      canStart: () => true,
      connection: { remote: 'target', endpoint: { kind: 'unix', socketPath: '/run/lxd/socket' } },
    });
    const error: unknown = await driver.create('base', 'pod').catch((value: unknown) => value);
    expect(error).toBeInstanceOf(LxdCreateIndeterminateError);
    expect(error).toMatchObject({
      outcome: 'indeterminate',
      cause: { message: 'LXD operation timed out', cause: reason },
    });
    expect(((error as Error).cause as Error).cause).toBe(reason);
  } finally {
    timeout.mockRestore();
  }
});

it.each([
  { status: 403, outcome: 'failed' },
  { status: 500, outcome: 'indeterminate' },
] as const)(
  'classifies explicit creation HTTP $status using its own response',
  async ({ status, outcome }) => {
    const writes: ExecRequest[] = [];
    const exec: Exec = (request) => {
      const observed = identityResponse(request);
      if (observed !== undefined)
        return Promise.resolve({ exitCode: 0, signal: null, stdout: observed, stderr: '' });
      if (request.args?.at(-1)?.includes('/images/aliases/'))
        return Promise.resolve({
          exitCode: 0,
          signal: null,
          stdout: `HTTP/1.1 200 OK\r\n\r\n${JSON.stringify({ metadata: { target: 'a'.repeat(64) } })}`,
          stderr: '',
        });
      writes.push(request);
      return Promise.resolve({
        exitCode: 22,
        signal: null,
        stdout: `HTTP/1.1 ${String(status)} Error\r\n\r\n${JSON.stringify({ type: 'error', error_code: status, error: 'daemon refusal' })}`,
        stderr: '',
      });
    };
    const driver = createLxdDriver({
      exec,
      project: 'chosen',
      canStart: () => true,
      connection: { remote: 'target', endpoint: { kind: 'unix', socketPath: '/run/lxd/socket' } },
    });
    const error: unknown = await driver.create('base', 'pod').catch((value: unknown) => value);
    expect(writes).toHaveLength(1);
    expect(error).toMatchObject({ outcome });
    if (status === 500) expect(error).toBeInstanceOf(LxdCreateIndeterminateError);
    else expect(error).toMatchObject({ providerDiagnostic: 'daemon refusal' });
  },
);

it('resolves a fingerprint prefix to the full fingerprint on the selected daemon', async () => {
  const calls: ExecRequest[] = [];
  const fingerprint = 'a'.repeat(64);
  const exec: Exec = (request) => {
    calls.push(request);
    const observed = identityResponse(request);
    if (observed !== undefined)
      return Promise.resolve({ exitCode: 0, signal: null, stdout: observed, stderr: '' });
    const path = request.args?.at(-1) ?? '';
    if (path.includes('/images/aliases/'))
      return Promise.resolve({
        exitCode: 22,
        signal: null,
        stdout: 'HTTP/1.1 404 Not Found\r\n\r\n{}',
        stderr: '',
      });
    // LXD 5.21 requires at least 12 lowercase hex digits for a fingerprint lookup.
    // https://github.com/canonical/lxd/blob/lxd-5.21.11/lxd/images.go#L127-L142
    if (path.includes('/images/aaaaaaaaaaaa?'))
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: `HTTP/1.1 200 OK\r\n\r\n${JSON.stringify({ metadata: { fingerprint } })}`,
        stderr: '',
      });
    if (path.endsWith('/instances?project=chosen'))
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: 'HTTP/1.1 200 OK\r\n\r\n{"type":"sync"}',
        stderr: '',
      });
    return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
  };
  const driver = createLxdDriver({
    exec,
    project: 'chosen',
    canStart: () => true,
    connection: { remote: 'target', endpoint: { kind: 'unix', socketPath: '/run/lxd/socket' } },
  });
  await driver.create('aaaaaaaaaaaa', 'pod');
  expect(calls.at(-1)?.stdin).toBe(
    JSON.stringify({ name: 'pod', source: { type: 'image', fingerprint } }),
  );
});

it('refuses image resolution when the selected client and endpoint disagree', async () => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    const identity = {
      environment: {
        certificate_fingerprint: 'cert',
        server_name: request.command === 'curl' ? 'other' : 'selected',
        server_pid: 1,
      },
      auth: 'trusted',
      auth_user_name: 'user',
    };
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout:
        request.command === 'curl'
          ? `HTTP/1.1 200 OK\r\n\r\n${JSON.stringify({ metadata: identity })}`
          : JSON.stringify(identity),
      stderr: '',
    });
  };
  const driver = createLxdDriver({
    exec,
    project: 'chosen',
    canStart: () => true,
    connection: { remote: 'target', endpoint: { kind: 'unix', socketPath: '/run/lxd/socket' } },
  });
  await expect(driver.create('base', 'pod')).rejects.toMatchObject({
    outcome: 'not-applied',
    cause: { message: 'LXD identity mismatch' },
  });
  expect(calls.some((call) => call.args?.includes('init'))).toBe(false);
});

it.each([
  ['create', 'base'],
  ['launch', 'images/alpine'],
] as const)('refuses %s for missing alias %s', async (operation, image) => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    const observed = identityResponse(request);
    if (observed !== undefined)
      return Promise.resolve({ exitCode: 0, signal: null, stdout: observed, stderr: '' });
    const alias = request.args?.at(-1)?.includes('/images/aliases/');
    return Promise.resolve({
      exitCode: 22,
      signal: null,
      stdout: alias
        ? 'HTTP/1.1 404 Not Found\r\n\r\n{}'
        : 'HTTP/1.1 400 Bad Request\r\n\r\n{"error":"Image fingerprint prefix must contain 12 characters or more"}',
      stderr: '',
    });
  };
  const driver = createLxdDriver({
    exec,
    project: 'chosen',
    canStart: () => true,
    connection: { remote: 'target', endpoint: { kind: 'unix', socketPath: '/run/lxd/socket' } },
  });
  await expect(driver[operation](image, 'pod')).rejects.toMatchObject({
    name: 'LxdImageNotFoundError',
  });
  expect(calls).toHaveLength(3);
  expect(
    calls.every((call) => !call.args?.includes('init') && !call.args?.includes('launch')),
  ).toBe(true);
});

it.each(['create', 'launch'] as const)(
  'pins %s to the resolved image even when its fingerprint is also an alias',
  async (operation) => {
    const calls: ExecRequest[] = [];
    const fingerprint = 'a'.repeat(64);
    const exec: Exec = (request) => {
      calls.push(request);
      const observed = identityResponse(request);
      if (observed !== undefined)
        return Promise.resolve({ exitCode: 0, signal: null, stdout: observed, stderr: '' });
      const path = request.args?.at(-1);
      // A second alias lookup would select a different image.
      const target = path?.includes(`/aliases/${fingerprint}?`) ? 'b'.repeat(64) : fingerprint;
      const body = path?.includes('/aliases/')
        ? { metadata: { target } }
        : path?.endsWith('/instances?project=chosen')
          ? { type: 'async', operation: '/1.0/operations/create-pod' }
          : path?.includes('/operations/create-pod/wait?')
            ? { metadata: { status_code: 200 } }
            : { type: 'sync' };
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: request.command === 'curl' ? `HTTP/1.1 200 OK\r\n\r\n${JSON.stringify(body)}` : '',
        stderr: '',
      });
    };
    const driver = createLxdDriver({
      exec,
      project: 'chosen',
      canStart: () => true,
      connection: { remote: 'target', endpoint: { kind: 'unix', socketPath: '/run/lxd/socket' } },
    });
    await driver[operation]('images/alpine', 'pod', { config: { 'user.label': 'value' } });
    expect(calls[2]?.args?.at(-1)).toContain('/images/aliases/images%2Falpine?project=chosen');
    expect(calls.slice(3).map((call) => [call.command, call.args?.at(-1)])).toEqual([
      ['curl', 'http://lxd/1.0/instances?project=chosen'],
      ['curl', 'http://lxd/1.0/operations/create-pod/wait?project=chosen&timeout=45'],
    ]);
    expect(calls[3]?.args).toContain('POST');
    expect(calls[3]?.stdin).toBe(
      JSON.stringify({
        name: 'pod',
        config: { 'user.label': 'value' },
        ...(operation === 'launch' ? { start: true } : {}),
        source: { type: 'image', fingerprint },
      }),
    );
  },
);

/** Model a daemon whose operation owns the created instance even after its name is reused. */
function launchFixture(scenario: string) {
  const controller = new AbortController();
  const abortReason = new Error('caller stopped waiting');
  const posts: unknown[] = [];
  const waits: string[] = [];
  const state = { createdRunning: false, replacementRunning: false };
  const exec: Exec = (request) => {
    const reply = (stdout: string, exitCode = 0) =>
      Promise.resolve({ stdout, exitCode, signal: null, stderr: '' });
    const http = (body: unknown) => reply(`HTTP/1.1 200 OK\r\n\r\n${JSON.stringify(body)}`);
    const observed = identityResponse(request, scenario === 'unsupported' ? [] : undefined);
    if (observed !== undefined) return reply(observed);
    const path = request.args?.at(-1) ?? '';
    if (path.includes('/aliases/')) {
      if (scenario === 'before dispatch') controller.abort(abortReason);
      return http({ metadata: { target: 'a'.repeat(64) } });
    }
    if (request.args?.includes('POST')) {
      expect(typeof request.stdin).toBe('string');
      posts.push(JSON.parse(String(request.stdin)) as unknown);
      if (scenario === 'lost POST reply') return reply('', 28);
      return http({ type: 'async', operation: '/1.0/operations/launch-pod' });
    }
    if (request.args?.includes('PUT')) {
      state.replacementRunning = true;
      return http({ type: 'sync' });
    }
    waits.push(path);
    if (scenario === 'deadline' && waits.length === 1)
      return reply(
        'HTTP/1.1 200 OK\r\n\r\n{"type":"error","error":"context deadline exceeded","error_code":500}\n\n',
      );
    if (scenario === 'deadline' && waits.length === 2) return reply('', 28);
    if (scenario === 'deadline pending' && waits.length === 1)
      return http({ type: 'error', error: 'context deadline exceeded', error_code: 500 });
    if (scenario === 'deadline pending' && waits.length === 2)
      return http({ metadata: { status_code: 103 } });
    if (scenario === 'slow' && waits.length === 1) return http({ metadata: { status_code: 103 } });
    if (scenario === 'slow' && waits.length === 2) return reply('', 28);
    if (scenario === 'interrupted start') {
      controller.abort(abortReason);
      return http({ metadata: { status_code: 103 } });
    }
    if (scenario === 'failed create' || scenario === 'failed start')
      return http({ metadata: { status_code: 400, err: scenario } });
    state.createdRunning = (posts[0] as { start?: boolean }).start === true;
    return http({ metadata: { status_code: 200 } });
  };
  const driver = createLxdDriver({
    exec,
    project: 'chosen',
    canStart: () => true,
    connection: { remote: 'target', endpoint: { kind: 'unix', socketPath: '/run/lxd/socket' } },
  });
  return {
    launch: () => driver.launch('base', 'pod', { signal: controller.signal }),
    posts,
    waits,
    state,
    abortReason,
  };
}

it.each(['deadline', 'deadline pending'])(
  'reports uncertainty when operation observation fails after %s',
  async (scenario) => {
    const fixture = launchFixture(scenario);
    await expect(fixture.launch()).rejects.toMatchObject({
      name: 'LxdCreateIndeterminateError',
      outcome: 'indeterminate',
    });
    expect(fixture.posts).toHaveLength(1);
    expect(fixture.waits).toEqual([
      'http://lxd/1.0/operations/launch-pod/wait?project=chosen&timeout=45',
    ]);
  },
);

it('starts only the instance created by the pinned POST when the name is reused', async () => {
  const fixture = launchFixture('replacement');
  await fixture.launch();
  expect(fixture.state).toEqual({ createdRunning: true, replacementRunning: false });
});

it('reports uncertainty after a pending status and a transport timeout', async () => {
  const fixture = launchFixture('slow');
  await expect(fixture.launch()).rejects.toMatchObject({
    name: 'LxdCreateIndeterminateError',
    outcome: 'indeterminate',
  });
  expect(fixture.posts).toHaveLength(1);
  expect(fixture.waits).toEqual([
    'http://lxd/1.0/operations/launch-pod/wait?project=chosen&timeout=45',
    'http://lxd/1.0/operations/launch-pod/wait?project=chosen&timeout=45',
  ]);
  expect(fixture.state).toEqual({ createdRunning: false, replacementRunning: false });
});

it('refuses launch before dispatch when the daemon lacks create-and-start', async () => {
  const fixture = launchFixture('unsupported');
  await expect(fixture.launch()).rejects.toBeInstanceOf(UnsupportedLxdVersionError);
  expect(fixture.posts).toEqual([]);
});

it('preserves the caller abort reason before dispatch', async () => {
  const fixture = launchFixture('before dispatch');
  await expect(fixture.launch()).rejects.toMatchObject({
    outcome: 'not-applied',
    cause: fixture.abortReason,
  });
  expect(fixture.posts).toEqual([]);
});

it.each(['lost POST reply', 'failed create', 'failed start', 'interrupted start'])(
  'reports an indeterminate launch after %s',
  async (scenario) => {
    const fixture = launchFixture(scenario);
    const launch = fixture.launch();
    await expect(launch).rejects.toBeInstanceOf(LxdCreateIndeterminateError);
    await expect(launch).rejects.toMatchObject({
      operation: 'launch',
      instanceName: 'pod',
      project: 'chosen',
    });
    expect(fixture.posts).toHaveLength(1);
    expect(fixture.posts[0]).toMatchObject({ start: true });
    expect(fixture.state.replacementRunning).toBe(false);
    if (scenario === 'lost POST reply') expect(fixture.waits).toEqual([]);
    else expect(fixture.waits).toHaveLength(1);
  },
);
