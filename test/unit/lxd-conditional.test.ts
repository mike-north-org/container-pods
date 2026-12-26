/** Conditional instance writes must retain the version returned by the server. */
import { expect, it, vi } from 'vitest';
import { createLxdDriver } from '../../src/lxd-driver.js';
import { parseApplyRequest } from '../../src/settings.js';
import type { Exec, ExecRequest } from '../../src/exec.js';
import { FakeLxd } from '../support/fake-lxd.js';
import { createLocalExec } from '../../src/exec.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

it('retains confirmed CPU when the concurrent memory observation expires', async () => {
  const fake = new FakeLxd('p');
  let patched = false;
  let states = 0;
  const exec: Exec = (request) => {
    if (request.command === 'curl' && request.args?.includes('PATCH')) patched = true;
    if (patched && request.args?.at(-1)?.includes('/instances/pod/state?') && ++states === 1)
      return new Promise(() => {});
    if (request.command === 'sh' && request.args?.includes('cpu-weight'))
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    return fake.exec(request);
  };
  const driver = createLxdDriver({
    exec,
    project: 'p',
    canStart: () => true,
    operationTimeoutMs: 100,
  });
  await driver.launch('image', 'pod');
  const parsed = parseApplyRequest({
    memoryMax: { action: 'set', value: 268435456 },
    cpuWeight: { action: 'set', value: 500 },
  });
  if (!parsed.ok) throw new Error(parsed.error);
  vi.useFakeTimers();
  try {
    const result = driver.apply('pod', parsed.value).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1000);
    expect(((await result) as { partial: unknown }).partial).toMatchObject({
      memoryMax: { status: 'configured-only' },
      cpuWeight: { status: 'enforced' },
    });
  } finally {
    vi.useRealTimers();
  }
});

it('retains verified memory configuration when its live observation expires', async () => {
  const fake = new FakeLxd('p');
  let patched = false;
  let readsAfterPatch = 0;
  let afterStall = 0;
  let stalled = false;
  const exec: Exec = (request) => {
    if (stalled) afterStall++;
    if (request.command === 'curl' && request.args?.includes('PATCH')) patched = true;
    if (
      patched &&
      request.args?.at(-1)?.includes('/instances/pod/state?') &&
      ++readsAfterPatch === 1
    ) {
      request.signal?.addEventListener(
        'abort',
        () => {
          stalled = true;
        },
        { once: true },
      );
      return new Promise(() => {});
    }
    return fake.exec(request);
  };
  const driver = createLxdDriver({
    exec,
    project: 'p',
    canStart: () => true,
    operationTimeoutMs: 100,
  });
  await driver.launch('image', 'pod');
  const parsed = parseApplyRequest({
    memoryMax: { action: 'set', value: 268435456 },
    cpuWeight: { action: 'set', value: 500 },
  });
  if (!parsed.ok) throw new Error(parsed.error);
  vi.useFakeTimers();
  try {
    const result = driver.apply('pod', parsed.value).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1000);
    expect(((await result) as { partial: unknown }).partial).toMatchObject({
      memoryMax: { status: 'configured-only' },
    });
    expect(afterStall).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('retains confirmed memory when a later CPU write expires', async () => {
  const fake = new FakeLxd('p');
  fake.allowLowLevel = true;
  let writes = 0;
  let patchBody = '';
  const exec: Exec = (request) => {
    if (request.command === 'curl' && request.args?.includes('PATCH')) {
      writes++;
      patchBody = String(request.stdin);
    }
    if (request.command === 'sh' && request.args?.includes('cpu-weight')) {
      writes++;
      return new Promise(() => {});
    }
    return fake.exec(request);
  };
  const driver = createLxdDriver({
    exec,
    project: 'p',
    canStart: () => true,
    operationTimeoutMs: 100,
  });
  await driver.launch('image', 'pod');
  const parsed = parseApplyRequest({
    memoryMax: { action: 'set', value: 268435456 },
    cpuWeight: { action: 'set', value: 500 },
  });
  if (!parsed.ok) throw new Error(parsed.error);
  vi.useFakeTimers();
  try {
    const result = driver.apply('pod', parsed.value).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1000);
    const error = (await result) as { outcome: string; partial: { memoryMax?: unknown } };
    expect(error.outcome).toBe('indeterminate');
    expect(error.partial.memoryMax).toMatchObject({ status: 'enforced' });
    expect(writes).toBe(2);
    expect(JSON.parse(patchBody)).toMatchObject({
      config: {
        'limits.memory': '268435456',
        'raw.lxc': expect.stringContaining('cpu.weight') as string,
      },
    });
  } finally {
    vi.useRealTimers();
  }
});

it('does not write memory after its preflight observation expires', async () => {
  const fake = new FakeLxd('p');
  let writes = 0;
  let hold = false;
  const exec: Exec = (request) => {
    if (request.args?.includes('PATCH')) writes++;
    if (hold && request.args?.at(-1)?.includes('/instances/pod/state?'))
      return new Promise(() => {});
    return fake.exec(request);
  };
  const driver = createLxdDriver({
    exec,
    project: 'p',
    canStart: () => true,
    operationTimeoutMs: 100,
  });
  await driver.create('image', 'pod');
  const parsed = parseApplyRequest({ memoryMax: { action: 'set', value: 268435456 } });
  if (!parsed.ok) throw new Error(parsed.error);
  hold = true;
  vi.useFakeTimers();
  try {
    const result = driver.apply('pod', parsed.value).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1000);
    expect(((await result) as { outcome: string }).outcome).toBe('not-applied');
    expect(writes).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it.each(['settings', 'pinIPv4'] as const)(
  'reports a pending %s write as indeterminate at its deadline',
  async (operation) => {
    const fake = new FakeLxd('p');
    let writes = 0;
    const exec: Exec = (request) => {
      if (request.command === 'curl' && request.args?.includes('PATCH')) {
        writes++;
        return Promise.resolve({
          exitCode: 0,
          signal: null,
          stderr: '',
          stdout: 'HTTP/1.1 200 OK\r\n\r\n{"type":"async","operation":"/1.0/operations/fixture"}',
        });
      }
      if (request.args?.at(-1)?.includes('/operations/fixture/wait?'))
        return Promise.resolve({
          exitCode: 0,
          signal: null,
          stderr: '',
          stdout: 'HTTP/1.1 200 OK\r\n\r\n{"metadata":{"status_code":103}}',
        });
      return fake.exec(request);
    };
    const driver = createLxdDriver({
      exec,
      project: 'p',
      canStart: () => true,
      operationTimeoutMs: 100,
    });
    await driver.create('image', 'pod');
    const parsed = parseApplyRequest({ memoryMax: { action: 'set', value: 268435456 } });
    if (!parsed.ok) throw new Error(parsed.error);
    vi.useFakeTimers();
    try {
      const call =
        operation === 'settings'
          ? driver.apply('pod', parsed.value)
          : driver.pinIPv4('pod', { device: 'eth0', address: '203.0.113.7' });
      const result = expect(call).rejects.toMatchObject({ outcome: 'indeterminate' });
      await vi.advanceTimersByTimeAsync(1000);
      await result;
      expect(writes).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each([412, 500])(
  'treats unstructured HTTP %i at a settings write as indeterminate',
  async (status) => {
    const fake = new FakeLxd('p');
    let writes = 0;
    const exec: Exec = (request) => {
      if (request.command === 'curl' && request.args?.includes('PATCH')) {
        writes++;
        return Promise.resolve({
          exitCode: 22,
          signal: null,
          stderr: '',
          stdout: `HTTP/1.1 ${String(status)} Error\r\n\r\nproxy error`,
        });
      }
      return fake.exec(request);
    };
    const driver = createLxdDriver({ exec, project: 'p', canStart: () => true });
    await driver.create('image', 'pod');
    const parsed = parseApplyRequest({ memoryMax: { action: 'set', value: 268435456 } });
    if (!parsed.ok) throw new Error(parsed.error);
    await expect(driver.apply('pod', parsed.value)).rejects.toMatchObject({
      outcome: 'indeterminate',
    });
    expect(writes).toBe(1);
  },
);

it('classifies an invalid write validator before dispatch', async () => {
  const fake = new FakeLxd('p');
  let writes = 0;
  const exec: Exec = async (request) => {
    if (request.args?.includes('PATCH')) writes++;
    const result = await fake.exec(request);
    if (
      request.command === 'curl' &&
      request.args?.at(-1)?.includes('/instances/pod?') &&
      !request.args.includes('PATCH')
    )
      return { ...result, stdout: result.stdout.replace(/ETag: [^\r]+/i, 'ETag: weak') };
    return result;
  };
  const driver = createLxdDriver({ exec, project: 'p', canStart: () => true });
  await driver.create('image', 'pod');
  const parsed = parseApplyRequest({ memoryMax: { action: 'set', value: 268435456 } });
  if (!parsed.ok) throw new Error(parsed.error);
  await expect(driver.apply('pod', parsed.value)).rejects.toMatchObject({ outcome: 'not-applied' });
  expect(writes).toBe(0);
});

it('ends a stalled identity wrapper and its child at the deadline', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lxd-deadline-'));
  const path = join(dir, 'wrapper.sh');
  await writeFile(path, '#!/bin/sh\nsleep 2 &\nwait\n');
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(200));
  try {
    const fake = new FakeLxd('p');
    const local = createLocalExec();
    const exec: Exec = (request) =>
      request.command === 'env' && request.args?.includes('query')
        ? local({ ...request, command: '/bin/sh', args: [path] })
        : fake.exec(request);
    const driver = createLxdDriver({ exec, project: 'p', canStart: () => true });
    const started = Date.now();
    await expect(
      driver.pinIPv4('pod', { device: 'eth0', address: '203.0.113.7' }),
    ).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(1200);
  } finally {
    spy.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
});

it('bounds a stalled identity query before a write', async () => {
  vi.useFakeTimers();
  try {
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((milliseconds) => {
      expect(milliseconds).toBe(60000);
      const controller = new AbortController();
      setTimeout(() => {
        controller.abort();
      }, 10);
      return controller.signal;
    });
    const fake = new FakeLxd('p');
    const exec: Exec = (request) => {
      if (request.command === 'env' && request.args?.includes('query'))
        return new Promise((_resolve, reject) => {
          request.signal?.addEventListener('abort', () => {
            reject(new Error('identity timed out'));
          });
        });
      return fake.exec(request);
    };
    const driver = createLxdDriver({ exec, project: 'p', canStart: () => true });
    await driver.create('image', 'pod');
    const parsed = parseApplyRequest({ memoryMax: { action: 'set', value: 268435456 } });
    if (!parsed.ok) throw new Error(parsed.error);
    const pending = driver.apply('pod', parsed.value);
    const rejection = expect(pending).rejects.toMatchObject({ outcome: 'not-applied' });
    await vi.advanceTimersByTimeAsync(60001);
    await rejection;
    expect(fake.memoryWrites).toBe(0);
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

it('preserves the read description even if a description-only edit races the write', async () => {
  const fake = new FakeLxd('p');
  let attempts = 0;
  const exec: Exec = async (request) => {
    if (request.command === 'curl' && request.args?.includes('PATCH')) {
      attempts++;
      await fake.exec({
        command: 'curl',
        args: ['PATCH', 'http://lxd/1.0/instances/pod?project=p'],
        stdin: JSON.stringify({ description: 'concurrent edit' }),
      });
    }
    return fake.exec(request);
  };
  const driver = createLxdDriver({ exec, project: 'p', canStart: () => true });
  await driver.create('image', 'pod');
  const parsed = parseApplyRequest({ memoryMax: { action: 'set', value: 268435456 } });
  if (!parsed.ok) throw new Error(parsed.error);
  expect((await driver.apply('pod', parsed.value)).memoryMax?.status).toBe('configured-only');
  expect(attempts).toBe(1);
  const instance = await fake.exec({
    command: 'curl',
    args: ['http://lxd/1.0/instances/pod?project=p'],
  });
  expect(instance.stdout).toContain('existing description');
  expect(instance.stdout).not.toContain('concurrent edit');
});

it('refuses both writes when client and HTTP connections reach different daemons', async () => {
  const fake = new FakeLxd('p');
  const exec: Exec = async (request) => {
    const result = await fake.exec(request);
    if (request.command === 'curl' && request.args?.at(-1)?.includes('/1.0?'))
      return {
        ...result,
        stdout: result.stdout.replace('"server_name":"node"', '"server_name":"other"'),
      };
    return result;
  };
  const driver = createLxdDriver({ exec, project: 'p', canStart: () => true });
  await driver.create('image', 'pod');
  const before = fake.writes;
  const request = parseApplyRequest({ memoryMax: { action: 'set', value: 268435456 } });
  if (!request.ok) throw new Error(request.error);
  await expect(driver.apply('pod', request.value)).rejects.toMatchObject({
    outcome: 'not-applied',
  });
  await expect(
    driver.pinIPv4('pod', { device: 'eth0', address: '203.0.113.7' }),
  ).rejects.toMatchObject({
    outcome: 'not-applied',
    cause: { message: expect.stringContaining('identity mismatch') as string },
  });
  expect(fake.writes).toBe(before);
});

it('does not resolve a new client connection for apply observations', async () => {
  const fake = new FakeLxd('p');
  let clientQueries = 0;
  const exec: Exec = (request) => {
    if (request.command === 'env' && request.args?.includes('query')) {
      clientQueries++;
      if (clientQueries > 1) throw new Error('default remote changed');
    }
    return fake.exec(request);
  };
  const driver = createLxdDriver({ exec, project: 'p', canStart: () => true });
  await driver.create('image', 'pod');
  const request = parseApplyRequest({ memoryMax: { action: 'set', value: 268435456 } });
  if (!request.ok) throw new Error(request.error);
  expect((await driver.apply('pod', request.value)).memoryMax?.status).toBe('configured-only');
  expect(clientQueries).toBe(1);
});

it('refuses both write paths on an old server without writing', async () => {
  const fake = new FakeLxd('p');
  const exec: Exec = (request) =>
    request.command === 'curl' && request.args?.at(-1)?.includes('/1.0?')
      ? Promise.resolve({
          exitCode: 0,
          signal: null,
          stderr: '',
          stdout:
            'HTTP/1.1 200 OK\r\n\r\n{"metadata":{"auth":"trusted","auth_user_name":"user","environment":{"server_version":"5.17","server_clustered":false,"server_name":"node","server_pid":42,"certificate_fingerprint":"fp"}}}',
        })
      : fake.exec(request);
  const driver = createLxdDriver({ exec, project: 'p', canStart: () => true });
  await driver.create('image', 'pod');
  const before = fake.writes;
  const parsed = parseApplyRequest({ memoryMax: { action: 'set', value: 268435456 } });
  if (!parsed.ok) throw new Error(parsed.error);
  expect((await driver.apply('pod', parsed.value)).memoryMax?.status).toBe('unsupported');
  const cpu = parseApplyRequest({ cpuWeight: { action: 'set', value: 500 } });
  if (!cpu.ok) throw new Error(cpu.error);
  expect((await driver.apply('pod', cpu.value)).cpuWeight?.status).toBe('unsupported');
  const both = parseApplyRequest({
    memoryMax: { action: 'set', value: 268435456 },
    cpuWeight: { action: 'set', value: 500 },
  });
  if (!both.ok) throw new Error(both.error);
  expect(await driver.apply('pod', both.value)).toMatchObject({
    memoryMax: { status: 'unsupported' },
    cpuWeight: { status: 'unsupported' },
  });
  await expect(
    driver.pinIPv4('pod', { device: 'eth0', address: '203.0.113.7' }),
  ).rejects.toMatchObject({
    outcome: 'not-applied',
    message: expect.stringContaining('Unsupported LXD server version') as string,
  });
  expect(fake.writes).toBe(before);
});

it('does not overwrite a concurrent change in the fake backend', async () => {
  const fake = new FakeLxd('project-a');
  let attempts = 0;
  const exec: Exec = async (request) => {
    if (request.command === 'curl' && request.args?.includes('PATCH')) {
      attempts++;
      const changed = await fake.exec({
        command: 'env',
        args: [
          'LXC_ALIASES=1',
          'lxc',
          '--project',
          'project-a',
          'config',
          'set',
          '--',
          'pod',
          'limits.memory=536870912',
        ],
      });
      expect(changed.exitCode).toBe(0);
    }
    return fake.exec(request);
  };
  const driver = createLxdDriver({ exec, project: 'project-a', canStart: () => true });
  await driver.create('image', 'pod');
  const parsed = parseApplyRequest({
    memoryMax: { action: 'set', value: 268435456 },
    cpuWeight: { action: 'set', value: 100 },
    nice: { action: 'leave' },
    extensions: { example: { action: 'clear' }, skip: { action: 'leave' } },
  });
  if (!parsed.ok) throw new Error(parsed.error);
  const result = await driver.apply('pod', parsed.value);
  expect(result.memoryMax?.status).toBe('conflict');
  expect(result.cpuWeight?.status).toBe('conflict');
  expect(result.nice).toBeUndefined();
  expect(result.extensions?.['example']?.status).toBe('unsupported');
  expect(result.extensions?.['skip']).toBeUndefined();
  expect(Object.isFrozen(result)).toBe(true);
  expect(Object.isFrozen(result.memoryMax)).toBe(true);
  expect((await driver.get('pod'))?.metadata['limits.memory']).toBe('536870912');
  expect(fake.memoryWrites).toBe(0);
  expect(attempts).toBe(1);
});

it('refuses to overwrite an instance changed after the read', async () => {
  const calls: ExecRequest[] = [];
  let value = 'before';
  const exec: Exec = (request) => {
    calls.push(request);
    const args = request.args ?? [];
    const ok = (stdout: string) =>
      Promise.resolve({ exitCode: 0, signal: null, stdout, stderr: '' });
    if (request.command === 'printenv')
      return Promise.resolve({ exitCode: 1, signal: null, stdout: '', stderr: '' });
    if (args.includes('get-default')) return ok('local\n');
    if (args.includes('remote') && args.includes('list'))
      return ok(JSON.stringify({ local: { Addr: 'unix:///tmp/lxd.socket' } }));
    if (request.command === 'curl') {
      if (args.at(-1)?.includes('/1.0?'))
        return ok(
          'HTTP/1.1 200 OK\r\n\r\n{"metadata":{"auth":"trusted","auth_user_name":"user","environment":{"server_version":"5.21.11","server_clustered":false,"server_name":"node","server_pid":42,"certificate_fingerprint":"fp"}}}',
        );
      if (args.includes('PATCH')) {
        expect(args).toContain('If-Match: "version-1"');
        value = 'concurrent';
        return Promise.resolve({
          exitCode: 22,
          signal: null,
          stdout:
            'HTTP/1.1 412 Precondition Failed\r\n\r\n{"type":"error","error_code":412,"error":"precondition failed"}',
          stderr: '',
        });
      }
      return ok(
        'HTTP/1.1 200 OK\r\nETag: "version-1"\r\n\r\n' +
          JSON.stringify({
            metadata: { description: '', type: 'container', expanded_config: {}, profiles: [] },
          }),
      );
    }
    if (args.includes('/1.0?project=project-a'))
      return ok(
        JSON.stringify({
          auth: 'trusted',
          auth_user_name: 'user',
          environment: {
            server_clustered: false,
            kernel_architecture: 'x86_64',
            server_name: 'node',
            server_pid: 42,
            certificate_fingerprint: 'fp',
          },
        }),
      );
    if (args.includes('/1.0/instances/pod/state?project=project-a')) return ok('{}');
    throw new Error(`Unexpected command ${request.command}`);
  };
  const parsed = parseApplyRequest({ memoryMax: { action: 'set', value: 268435456 } });
  if (!parsed.ok) throw new Error(parsed.error);
  const result = await createLxdDriver({ exec, project: 'project-a', canStart: () => true }).apply(
    'pod',
    parsed.value,
  );
  expect(result.memoryMax?.status).toBe('conflict');
  expect(value).toBe('concurrent');
  expect(calls.some((call) => call.command === 'env' && call.args?.includes('--request'))).toBe(
    false,
  );
  expect(calls.some((call) => call.args?.some((arg) => arg.includes('/operations/')))).toBe(false);
});

it.each(['unknown', 'oidc', 'missing-curl'])('fails before writing for %s', async (scenario) => {
  const calls: ExecRequest[] = [];
  const fake = new FakeLxd('project-a');
  const exec: Exec = (request) => {
    calls.push(request);
    const args = request.args ?? [];
    const ok = (stdout: string) =>
      Promise.resolve({ exitCode: 0, signal: null, stdout, stderr: '' });
    if (args.includes('remote') && args.includes('list') && scenario !== 'missing-curl')
      return ok(
        JSON.stringify(
          scenario === 'unknown'
            ? {}
            : {
                local:
                  scenario === 'oidc'
                    ? { Addr: 'https://example.test', AuthType: 'oidc' }
                    : { Addr: 'unix:///tmp/lxd.socket' },
              },
        ),
      );
    if (request.command === 'curl') return Promise.reject(new Error('curl unavailable'));
    return fake.exec(request);
  };
  const parsed = parseApplyRequest({ memoryMax: { action: 'set', value: 268435456 } });
  if (!parsed.ok) throw new Error(parsed.error);
  await expect(
    createLxdDriver({ exec, project: 'project-a', canStart: () => true }).apply(
      'pod',
      parsed.value,
    ),
  ).rejects.toMatchObject({
    outcome: 'not-applied',
    cause: {
      message: expect.stringContaining(
        scenario === 'unknown'
          ? 'remote'
          : scenario === 'oidc'
            ? 'authentication'
            : 'curl unavailable',
      ) as string,
    },
  });
  expect(calls.some((call) => call.command === 'curl')).toBe(scenario === 'missing-curl');
  expect(calls.some((call) => call.args?.includes('PATCH'))).toBe(false);
});

it('reports a non-conflict write failure as failed', async () => {
  const fake = new FakeLxd('project-a');
  fake.memoryRefusal = 'denied';
  let writes = 0;
  const exec: Exec = (request) => {
    if (request.args?.includes('PATCH')) writes++;
    return fake.exec(request);
  };
  const driver = createLxdDriver({ exec, project: 'project-a', canStart: () => true });
  await driver.create('image', 'pod');
  const parsed = parseApplyRequest({ memoryMax: { action: 'set', value: 268435456 } });
  if (!parsed.ok) throw new Error(parsed.error);
  await expect(driver.apply('pod', parsed.value)).rejects.toMatchObject({
    outcome: 'failed',
    message: 'LXD write failed',
    providerDiagnostic: expect.stringContaining('denied') as string,
  });
  expect(writes).toBe(1);
});

it('reports a potentially committed write when its response is lost', async () => {
  const fake = new FakeLxd('p');
  const exec: Exec = async (request) => {
    if (request.args?.includes('PATCH')) {
      await fake.exec(request);
      throw new Error('connection lost');
    }
    return fake.exec(request);
  };
  const driver = createLxdDriver({ exec, project: 'p', canStart: () => true });
  await driver.create('image', 'pod');
  const request = parseApplyRequest({ memoryMax: { action: 'set', value: 268435456 } });
  if (!request.ok) throw new Error(request.error);
  await expect(driver.apply('pod', request.value)).rejects.toMatchObject({
    outcome: 'indeterminate',
    cause: { message: 'connection lost' },
  });
  expect(fake.memoryWrites).toBe(1);
});

it('reports a potentially committed memory write after an operation failure', async () => {
  const fake = new FakeLxd('p');
  let attempts = 0;
  const exec: Exec = async (request) => {
    if (request.command === 'curl' && request.args?.includes('PATCH')) {
      attempts++;
      await fake.exec(request);
      return {
        exitCode: 0,
        signal: null,
        stderr: '',
        stdout: 'HTTP/1.1 202 Accepted\r\n\r\n{"type":"async","operation":"/1.0/operations/a"}',
      };
    }
    if (request.command === 'curl' && request.args?.at(-1)?.includes('/operations/'))
      return {
        exitCode: 0,
        signal: null,
        stderr: '',
        stdout: 'HTTP/1.1 200 OK\r\n\r\n{"metadata":{"status_code":400,"err":"failed"}}',
      };
    return fake.exec(request);
  };
  const driver = createLxdDriver({ exec, project: 'p', canStart: () => true });
  await driver.create('image', 'pod');
  const parsed = parseApplyRequest({ memoryMax: { action: 'set', value: 268435456 } });
  if (!parsed.ok) throw new Error(parsed.error);
  await expect(driver.apply('pod', parsed.value)).rejects.toMatchObject({
    outcome: 'indeterminate',
    message: expect.stringContaining('failed') as string,
  });
  expect(attempts).toBe(1);
});

it('fails a clear when the post-write expanded configuration has a memory limit', async () => {
  const fake = new FakeLxd('p');
  let written = false;
  const exec: Exec = async (request) => {
    if (request.command === 'curl' && request.args?.includes('PATCH')) written = true;
    const response = await fake.exec(request);
    if (written && request.command === 'curl' && !request.args?.includes('PATCH')) {
      return {
        ...response,
        stdout:
          'HTTP/1.1 200 OK\r\nETag: "v"\r\n\r\n' +
          JSON.stringify({
            metadata: { expanded_config: { 'limits.memory': '536870912' } },
          }),
      };
    }
    return response;
  };
  const driver = createLxdDriver({ exec, project: 'p', canStart: () => true });
  await driver.create('image', 'pod');
  const request = parseApplyRequest({ memoryMax: { action: 'clear' } });
  if (!request.ok) throw new Error(request.error);
  await expect(driver.apply('pod', request.value)).rejects.toMatchObject({
    outcome: 'indeterminate',
  });
});

it('fails when memory enforcement becomes soft after the write', async () => {
  const fake = new FakeLxd('p');
  let written = false;
  const exec: Exec = async (request) => {
    if (request.command === 'curl' && request.args?.includes('PATCH')) written = true;
    const response = await fake.exec(request);
    if (
      written &&
      request.command === 'curl' &&
      !request.args?.includes('PATCH') &&
      request.args?.at(-1)?.includes('/instances/pod?')
    )
      return {
        ...response,
        stdout:
          'HTTP/1.1 200 OK\r\n\r\n' +
          JSON.stringify({
            metadata: {
              expanded_config: { 'limits.memory': '268435456', 'limits.memory.enforce': 'soft' },
            },
          }),
      };
    return response;
  };
  const driver = createLxdDriver({ exec, project: 'p', canStart: () => true });
  await driver.create('image', 'pod');
  const parsed = parseApplyRequest({ memoryMax: { action: 'set', value: 268435456 } });
  if (!parsed.ok) throw new Error(parsed.error);
  await expect(driver.apply('pod', parsed.value)).rejects.toMatchObject({
    outcome: 'indeterminate',
  });
});
