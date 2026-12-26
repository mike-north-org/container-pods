/** Preparation must observe isolation and readiness before claiming success. */
import { expect, it, vi } from 'vitest';
import { createLxdDriver, parseNodeProfile } from '../../src/index.js';
import type { Exec, ExecRequest } from '../../src/exec.js';
import { lxdHttpFixture } from '../support/lxd-http-fixture.js';

it.each([1, 2, 3, 4, 5, 6])(
  'does not dispatch a later preparation step after step %i expires',
  async (stalled) => {
    vi.useFakeTimers();
    try {
      const calls: ExecRequest[] = [];
      const base = lxdHttpFixture(
        (request) =>
          Promise.resolve({
            exitCode: 0,
            signal: null,
            stderr: '',
            stdout: request.args?.at(-1)?.includes('recursion=1') ? '[]' : '{"config":{}}',
          }),
        'default',
      );
      const exec: Exec = (request) => {
        calls.push(request);
        if (calls.length === stalled) return new Promise(() => {});
        return base(request);
      };
      const driver = createLxdDriver({
        exec,
        project: 'default',
        canStart: () => true,
        operationTimeoutMs: 100,
      });
      const parsed = parseNodeProfile({
        profiles: [
          { name: 'first', config: {}, devices: {} },
          { name: 'second', config: {}, devices: {} },
        ],
      });
      if (!parsed.ok) throw new Error(parsed.error);
      const result = driver.prepare(parsed.value).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(2000);
      expect(await result).toBeInstanceOf(Error);
      expect(calls).toHaveLength(stalled);
    } finally {
      vi.useRealTimers();
    }
  },
);

it('stops preparation after the first accepted write expires', async () => {
  vi.useFakeTimers();
  try {
    let posts = 0;
    const base = lxdHttpFixture(
      (request) =>
        Promise.resolve({
          exitCode: 0,
          signal: null,
          stderr: '',
          stdout: request.args?.at(-1)?.includes('recursion=1') ? '[]' : '{"config":{}}',
        }),
      'default',
    );
    const exec: Exec = (request) => {
      if (request.command === 'curl' && request.args?.includes('POST')) {
        posts++;
        return new Promise(() => {});
      }
      return base(request);
    };
    const driver = createLxdDriver({
      exec,
      project: 'default',
      canStart: () => true,
      operationTimeoutMs: 100,
    });
    const parsed = parseNodeProfile({
      profiles: [
        { name: 'first', config: {}, devices: {} },
        { name: 'second', config: {}, devices: {} },
      ],
    });
    if (!parsed.ok) throw new Error(parsed.error);
    const result = driver.prepare(parsed.value).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1000);
    expect(((await result) as { outcome: string }).outcome).toBe('indeterminate');
    expect(posts).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});

it('retains a confirmed resource when a later creation expires', async () => {
  vi.useFakeTimers();
  try {
    let posts = 0;
    const base = lxdHttpFixture(
      (request) =>
        Promise.resolve({
          exitCode: 0,
          signal: null,
          stderr: '',
          stdout: request.args?.at(-1)?.includes('recursion=1')
            ? '[]'
            : request.args?.at(-1)?.includes('/profiles/first')
              ? '{"name":"first","config":{},"devices":{}}'
              : '{"config":{}}',
        }),
      'default',
    );
    const exec: Exec = (request) => {
      if (request.command === 'curl' && request.args?.includes('POST') && ++posts === 2)
        return new Promise(() => {});
      return base(request);
    };
    const driver = createLxdDriver({
      exec,
      project: 'default',
      canStart: () => true,
      operationTimeoutMs: 100,
    });
    const parsed = parseNodeProfile({
      profiles: [
        { name: 'first', config: {}, devices: {} },
        { name: 'second', config: {}, devices: {} },
      ],
    });
    if (!parsed.ok) throw new Error(parsed.error);
    const result = driver.prepare(parsed.value).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1000);
    const partial = ((await result) as { partial: unknown[] }).partial;
    expect(partial).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'first', status: 'created' })]),
    );
    const length = partial.length;
    await vi.advanceTimersByTimeAsync(1000);
    expect(partial).toHaveLength(length);
  } finally {
    vi.useRealTimers();
  }
});

it.each(['refusal', 'listing'] as const)(
  'classifies the second prepare resource after a successful first creation: %s',
  async (scenario) => {
    let posts = 0;
    let lists = 0;
    const base = lxdHttpFixture((request) => {
      const path = request.args?.at(-1) ?? '';
      if (path.includes('recursion=1')) {
        lists++;
        if (scenario === 'listing' && lists === 2)
          return Promise.reject(new Error('second listing unavailable'));
        return Promise.resolve({ exitCode: 0, signal: null, stdout: '[]', stderr: '' });
      }
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: path.includes('/profiles/first')
          ? '{"name":"first","config":{},"devices":{}}'
          : '{"config":{}}',
        stderr: '',
      });
    }, 'default');
    const driver = createLxdDriver({
      project: 'default',
      canStart: () => true,
      exec: (request) => {
        if (request.command === 'curl' && request.args?.includes('POST')) {
          posts++;
          if (posts === 2)
            return Promise.resolve({
              exitCode: 22,
              signal: null,
              stderr: '',
              stdout:
                'HTTP/1.1 403 Forbidden\r\n\r\n{"type":"error","error_code":403,"error":"second refusal"}',
            });
        }
        return base(request);
      },
    });
    const parsed = parseNodeProfile({
      profiles: [
        { name: 'first', config: {}, devices: {} },
        { name: 'second', config: {}, devices: {} },
      ],
    });
    if (!parsed.ok) throw new Error(parsed.error);
    const rows = await driver.prepare(parsed.value);
    expect(rows[0]).toMatchObject({ name: 'first', status: 'created' });
    expect(posts).toBe(scenario === 'refusal' ? 2 : 1);
    expect(rows[1]).toMatchObject(
      scenario === 'refusal'
        ? {
            name: 'second',
            status: 'failed',
            outcome: 'failed',
            cause: { providerDiagnostic: 'second refusal' },
          }
        : {
            name: 'second',
            status: 'failed',
            outcome: 'not-applied',
            cause: { message: 'second listing unavailable' },
          },
    );
  },
);

it.each(['refusal', 'discovery'] as const)(
  'classifies prepare %s from the actual write boundary',
  async (scenario) => {
    const requests: ExecRequest[] = [];
    const base = lxdHttpFixture(
      (request) =>
        Promise.resolve({
          exitCode: 0,
          signal: null,
          stdout: request.args?.at(-1)?.includes('recursion=1') ? '[]' : '{"config":{}}',
          stderr: '',
        }),
      'default',
    );
    const driver = createLxdDriver({
      project: 'default',
      canStart: () => true,
      exec: (request) => {
        requests.push(request);
        if (scenario === 'discovery' && request.command === 'printenv')
          return Promise.reject(new Error('discovery unavailable'));
        if (request.command === 'curl' && request.args?.includes('POST'))
          return Promise.resolve({
            exitCode: 22,
            signal: null,
            stderr: '',
            stdout:
              'HTTP/1.1 403 Forbidden\r\n\r\n{"type":"error","error_code":403,"error":"provider refusal diagnostic"}',
          });
        return base(request);
      },
    });
    const profile = parseNodeProfile({ profiles: [{ name: 'dev', config: {}, devices: {} }] });
    if (!profile.ok) throw new Error(profile.error);
    const result = await driver.prepare(profile.value);
    expect(
      requests.filter((request) => request.command === 'curl' && request.args?.includes('POST')),
    ).toHaveLength(scenario === 'refusal' ? 1 : 0);
    expect(result[0]).toMatchObject(
      scenario === 'refusal'
        ? {
            status: 'failed',
            outcome: 'failed',
            cause: { providerDiagnostic: 'provider refusal diagnostic' },
          }
        : { status: 'failed', outcome: 'not-applied', cause: { message: 'discovery unavailable' } },
    );
  },
);

it.each([
  ['bridge', { 'ipv4.nat': '' }],
  ['ovn', { 'ipv4.address': 'auto' }],
])('refuses known generated %s values before any request', async (type, config) => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    return Promise.resolve({ exitCode: 0, signal: null, stdout: '{}', stderr: '' });
  };
  const parsed = parseNodeProfile({ networks: [{ name: 'net', type, config }] });
  if (!parsed.ok) throw new Error(parsed.error);
  expect(
    (
      await createLxdDriver({
        exec: lxdHttpFixture(exec, 'default'),
        project: 'default',
        canStart: () => true,
      }).prepare(parsed.value)
    )[0]?.status,
  ).toBe('failed');
  expect(calls).toHaveLength(0);
});

it('rejects an explicit empty fan NAT value that LXD fills', async () => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    return Promise.resolve({ exitCode: 0, signal: null, stdout: '{}', stderr: '' });
  };
  const parsed = parseNodeProfile({
    networks: [{ name: 'net', type: 'bridge', config: { 'bridge.mode': 'fan', 'ipv4.nat': '' } }],
  });
  if (!parsed.ok) throw new Error(parsed.error);
  expect(
    (
      await createLxdDriver({
        exec: lxdHttpFixture(exec, 'default'),
        project: 'default',
        canStart: () => true,
      }).prepare(parsed.value)
    )[0]?.status,
  ).toBe('failed');
  expect(calls).toHaveLength(0);
});

it('reports an unverified creation when the implicit profile cannot be read', async () => {
  const exec: Exec = (request) => {
    const path = request.args?.at(-1) ?? '';
    if (request.args?.includes('POST'))
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '{"type":"sync"}', stderr: '' });
    if (path.startsWith('/1.0/profiles/default'))
      return Promise.resolve({ exitCode: 1, signal: null, stdout: '', stderr: 'unavailable' });
    return Promise.resolve({ exitCode: 0, signal: null, stdout: '[]', stderr: '' });
  };
  const parsed = parseNodeProfile({ projects: [{ name: 'entry', config: {} }] });
  if (!parsed.ok) throw new Error(parsed.error);
  expect(
    (
      await createLxdDriver({
        exec: lxdHttpFixture(exec, 'default'),
        project: 'default',
        canStart: () => true,
      }).prepare(parsed.value)
    )[0],
  ).toMatchObject({
    status: 'created-unverified',
    error: 'Preparation failed',
    cause: { message: 'Implicit profile read failed', providerDiagnostic: 'unavailable' },
  });
});

it.each(['', 'auto'])('rejects generated fan underlay %s', async (value) => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    return Promise.resolve({ exitCode: 0, signal: null, stdout: '{}', stderr: '' });
  };
  const parsed = parseNodeProfile({
    networks: [
      {
        name: 'net',
        type: 'bridge',
        config: { 'bridge.mode': 'fan', 'fan.underlay_subnet': value },
      },
    ],
  });
  if (!parsed.ok) throw new Error(parsed.error);
  const result = await createLxdDriver({
    exec: lxdHttpFixture(exec, 'default'),
    project: 'default',
    canStart: () => true,
  }).prepare(parsed.value);
  expect(result[0]?.status).toBe('failed');
  expect(calls).toHaveLength(0);
});

it.each(['yes', 'on', 'TRUE', '1'])('honors enabled project feature %s', async (feature) => {
  const exec: Exec = (request) => {
    const path = request.args?.at(-1) ?? '';
    const value =
      path === '/1.0/projects/scope'
        ? { config: { 'features.profiles': feature } }
        : path.includes('recursion=1')
          ? [{ name: 'dev', config: {}, devices: {} }]
          : { name: 'dev', config: {}, devices: {} };
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify(value),
      stderr: '',
    });
  };
  const parsed = parseNodeProfile({ profiles: [{ name: 'dev', config: {}, devices: {} }] });
  if (!parsed.ok) throw new Error(parsed.error);
  expect(
    (
      await createLxdDriver({ exec, project: 'scope', canStart: () => true }).prepare(parsed.value)
    )[0]?.status,
  ).toBe('present');
});

it('does not report an implicit profile when its feature is explicitly empty', async () => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    if (request.args?.includes('POST'))
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '{"type":"sync"}', stderr: '' });
    const path = request.args?.at(-1) ?? '';
    const value = path.includes('recursion=1') ? [] : { name: 'entry', config: {} };
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify(value),
      stderr: '',
    });
  };
  const parsed = parseNodeProfile({
    projects: [{ name: 'entry', config: { 'features.profiles': '' } }],
  });
  if (!parsed.ok) throw new Error(parsed.error);
  const result = await createLxdDriver({
    exec: lxdHttpFixture(exec, 'default'),
    project: 'default',
    canStart: () => true,
  }).prepare(parsed.value);
  expect(result[0]).toMatchObject({
    status: 'created-mismatch',
    differingKeys: ['config.features.profiles'],
  });
  expect(calls.some((call) => call.args?.at(-1)?.startsWith('/1.0/profiles/default'))).toBe(false);
});

it('uses the direct read even when the list matched', async () => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    const matches = request.args?.at(-1)?.includes('recursion=1');
    const value = { name: 'entry', config: { 'user.key': matches ? 'wanted' : 'changed' } };
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify(matches ? [value] : value),
      stderr: '',
    });
  };
  const parsed = parseNodeProfile({
    projects: [{ name: 'entry', config: { 'user.key': 'wanted' } }],
  });
  if (!parsed.ok) throw new Error(parsed.error);
  expect(
    (
      await createLxdDriver({
        exec: lxdHttpFixture(exec, 'default'),
        project: 'default',
        canStart: () => true,
      }).prepare(parsed.value)
    )[0],
  ).toMatchObject({ status: 'conflict', differingKeys: ['config.user.key'] });
  expect(calls.every((call) => !call.args?.includes('--request'))).toBe(true);
});

it('does not write a network when its project feature is disabled', async () => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: '{"config":{"features.networks":"false"}}',
      stderr: '',
    });
  };
  const parsed = parseNodeProfile({ networks: [{ name: 'net', type: 'bridge', config: {} }] });
  if (!parsed.ok) throw new Error(parsed.error);
  expect(
    (
      await createLxdDriver({ exec, project: 'scope', canStart: () => true }).prepare(parsed.value)
    )[0]?.status,
  ).toBe('failed');
  expect(calls).toHaveLength(1);
  expect(calls.every((call) => !call.args?.includes('--request'))).toBe(true);
});

it.each([
  ['bridge', 'user.label', 'auto'],
  ['bridge', 'ipv4.address', 'none'],
  ['ovn', 'user.label', 'auto'],
])('compares preserved literal %s %s %s', async (type, key, value) => {
  const item = { name: 'net', type, config: { [key]: value }, managed: true, status: 'Created' };
  const exec: Exec = (request) => {
    const path = request.args?.at(-1) ?? '';
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify(
        path === '/1.0/projects/default'
          ? { config: {} }
          : path.includes('recursion=1')
            ? [item]
            : item,
      ),
      stderr: '',
    });
  };
  const parsed = parseNodeProfile({ networks: [{ name: 'net', type, config: { [key]: value } }] });
  if (!parsed.ok) throw new Error(parsed.error);
  expect(
    (
      await createLxdDriver({
        exec: lxdHttpFixture(exec, 'default'),
        project: 'default',
        canStart: () => true,
      }).prepare(parsed.value)
    )[0]?.status,
  ).toBe('present');
});

it('reports an acknowledged create mismatch after list, post, and direct read', async () => {
  const operations: string[] = [];
  let created = false;
  const exec: Exec = (request) => {
    const args = request.args ?? [];
    if (args.includes('POST')) {
      operations.push('post');
      created = true;
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '{"type":"sync"}', stderr: '' });
    } else operations.push(args.at(-1)?.includes('recursion=1') ? 'list' : 'read');
    const value = args.at(-1)?.includes('recursion=1')
      ? []
      : created
        ? { name: 'entry', config: { 'user.key': 'changed' } }
        : null;
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify(value),
      stderr: '',
    });
  };
  const parsed = parseNodeProfile({
    projects: [{ name: 'entry', config: { 'features.profiles': 'false', 'user.key': 'wanted' } }],
  });
  if (!parsed.ok) throw new Error(parsed.error);
  const result = await createLxdDriver({
    exec: lxdHttpFixture(exec, 'default'),
    project: 'default',
    canStart: () => true,
  }).prepare(parsed.value);
  expect(operations).toEqual(['list', 'post', 'read']);
  expect(result[0]).toMatchObject({
    status: 'created-mismatch',
    differingKeys: ['config.features.profiles', 'config.user.key'],
  });
});

it.each(['ipv4.address', 'ipv6.address'])(
  'rejects generated bridge %s independently',
  async (key) => {
    for (const value of ['', 'auto']) {
      const calls: ExecRequest[] = [];
      const exec: Exec = (request) => {
        calls.push(request);
        return Promise.resolve({ exitCode: 0, signal: null, stdout: '{}', stderr: '' });
      };
      const parsed = parseNodeProfile({
        networks: [{ name: 'net', type: 'bridge', config: { [key]: value } }],
      });
      if (!parsed.ok) throw new Error(parsed.error);
      const result = await createLxdDriver({
        exec,
        project: 'default',
        canStart: () => true,
      }).prepare(parsed.value);
      expect(result[0]?.status).toBe('failed');
      expect(calls).toHaveLength(0);
    }
  },
);

it.each([
  [
    'projects',
    { name: 'entry', config: { 'user.key': 'wanted' } },
    { name: 'entry', config: { 'user.key': 'other' } },
  ],
  [
    'storagePools',
    { name: 'entry', driver: 'dir', config: { 'user.key': 'wanted' } },
    { name: 'entry', driver: 'dir', config: { 'user.key': 'other' }, status: 'Created' },
  ],
  [
    'networks',
    { name: 'entry', type: 'bridge', config: { 'user.key': 'wanted' } },
    {
      name: 'entry',
      type: 'bridge',
      config: { 'user.key': 'other' },
      status: 'Created',
      managed: true,
    },
  ],
  [
    'profiles',
    { name: 'entry', config: { 'user.key': 'wanted' }, devices: {} },
    { name: 'entry', config: { 'user.key': 'other' }, devices: {} },
  ],
])('never mutates an existing conflicting %s resource', async (kind, item, observed) => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    const path = request.args?.at(-1) ?? '';
    const value =
      path === '/1.0/projects/default'
        ? { config: { 'features.networks': 'true', 'features.profiles': 'true' } }
        : path.includes('recursion=1')
          ? [observed]
          : observed;
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify(value),
      stderr: '',
    });
  };
  const parsed = parseNodeProfile({ [kind]: [item] });
  if (!parsed.ok) throw new Error(parsed.error);
  const driver = createLxdDriver({
    exec: lxdHttpFixture(exec, 'default'),
    project: 'default',
    canStart: () => true,
  });
  expect((await driver.prepare(parsed.value))[0]).toMatchObject({
    status: 'conflict',
    differingKeys: ['config.user.key'],
  });
  expect(calls.every((call) => !call.args?.includes('--request'))).toBe(true);
});

it('reports a post-create mismatch observed on read-back', async () => {
  const exec: Exec = (request) => {
    const args = request.args ?? [];
    if (args.includes('POST'))
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '{"type":"sync"}', stderr: '' });
    const value = args.at(-1)?.includes('recursion=1')
      ? []
      : { name: 'entry', config: { 'user.key': 'normalized' } };
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify(value),
      stderr: '',
    });
  };
  const parsed = parseNodeProfile({
    projects: [{ name: 'entry', config: { 'user.key': 'wanted', 'features.profiles': 'false' } }],
  });
  if (!parsed.ok) throw new Error(parsed.error);
  const driver = createLxdDriver({
    exec: lxdHttpFixture(exec, 'default'),
    project: 'default',
    canStart: () => true,
  });
  const outcome = (await driver.prepare(parsed.value))[0];
  expect(outcome?.status).toBe('created-mismatch');
  if (outcome?.status === 'created-mismatch')
    expect(outcome.differingKeys).toContain('config.user.key');
});

it.each(['bad project', 'bad/name', 'bad_name', '.', '*', '\ud800'])(
  'rejects invalid driver project %s',
  (project) => {
    const exec: Exec = () => {
      throw new Error('must not execute');
    };
    expect(() => createLxdDriver({ exec, project, canStart: () => true })).toThrow(
      'Invalid LXD project',
    );
  },
);

it('rejects a non-string project at runtime', () => {
  const exec: Exec = () => {
    throw new Error('must not execute');
  };
  expect(() =>
    createLxdDriver({ exec, project: undefined as unknown as string, canStart: () => true }),
  ).toThrow('Invalid LXD project');
});

it('reports the implicit default profile created with a project', async () => {
  const resources: Record<string, unknown>[] = [];
  const exec: Exec = (request) => {
    const args = request.args ?? [];
    if (args.at(-1) === '/1.0/profiles/default?project=work')
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stderr: '',
        stdout: '{"name":"default"}',
      });
    if (args.includes('POST')) {
      resources.push(JSON.parse(args[args.indexOf('--data') + 1] ?? '') as Record<string, unknown>);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '{"type":"sync"}', stderr: '' });
    }
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stderr: '',
      stdout: JSON.stringify(args.at(-1)?.includes('/projects/work') ? resources[0] : resources),
    });
  };
  const parsed = parseNodeProfile({ projects: [{ name: 'work', config: {} }] });
  if (!parsed.ok) throw new Error(parsed.error);
  const driver = createLxdDriver({
    exec: lxdHttpFixture(exec, 'default'),
    project: 'default',
    canStart: () => true,
  });
  expect((await driver.prepare(parsed.value))[0]).toMatchObject({
    status: 'created',
    alsoCreated: [{ kind: 'profile', name: 'default' }],
  });
});

it('refuses a scoped profile when the project falls back to default', async () => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify({ config: { 'features.profiles': 'false' } }),
      stderr: '',
    });
  };
  const parsed = parseNodeProfile({ profiles: [{ name: 'dev', config: {}, devices: {} }] });
  if (!parsed.ok) throw new Error(parsed.error);
  const driver = createLxdDriver({ exec, project: 'isolated', canStart: () => true });
  const outcome = (await driver.prepare(parsed.value))[0];
  expect(outcome?.status).toBe('failed');
  if (outcome?.status === 'failed')
    expect(outcome.cause).toMatchObject({
      message: expect.stringContaining('features.profiles') as string,
    });
  expect(calls.every((call) => !call.args?.includes('--request'))).toBe(true);
});

it('refuses non-ready pools even when listed configuration matches', async () => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    const item = { name: 'pool', driver: 'dir', config: {}, status: 'Pending' };
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify(request.args?.at(-1)?.includes('recursion=1') ? [item] : item),
      stderr: '',
    });
  };
  const parsed = parseNodeProfile({ storagePools: [{ name: 'pool', driver: 'dir', config: {} }] });
  if (!parsed.ok) throw new Error(parsed.error);
  const driver = createLxdDriver({
    exec: lxdHttpFixture(exec, 'default'),
    project: 'default',
    canStart: () => true,
  });
  expect((await driver.prepare(parsed.value))[0]?.status).toBe('failed');
  expect(calls.every((call) => !call.args?.includes('--request'))).toBe(true);
});

it('reports an unmanaged interface as a conflict without writing', async () => {
  const calls: ExecRequest[] = [];
  const item = { name: 'net', type: 'bridge', config: {}, managed: false };
  const exec: Exec = (request) => {
    calls.push(request);
    const path = request.args?.at(-1) ?? '';
    const value =
      path === '/1.0/projects/default'
        ? { config: {} }
        : path.includes('recursion=1')
          ? [item]
          : item;
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify(value),
      stderr: '',
    });
  };
  const parsed = parseNodeProfile({ networks: [{ name: 'net', type: 'bridge', config: {} }] });
  if (!parsed.ok) throw new Error(parsed.error);
  const driver = createLxdDriver({
    exec: lxdHttpFixture(exec, 'default'),
    project: 'default',
    canStart: () => true,
  });
  expect((await driver.prepare(parsed.value))[0]).toMatchObject({
    status: 'conflict',
    differingKeys: ['managed'],
  });
  expect(calls.every((call) => !call.args?.includes('--request'))).toBe(true);
});

it('rejects an auto-generated network value before writing', async () => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify({ config: { 'features.networks': 'true' } }),
      stderr: '',
    });
  };
  const parsed = parseNodeProfile({
    networks: [{ name: 'net', type: 'bridge', config: { 'ipv4.address': 'auto' } }],
  });
  if (!parsed.ok) throw new Error(parsed.error);
  const driver = createLxdDriver({ exec, project: 'isolated', canStart: () => true });
  const outcome = (await driver.prepare(parsed.value))[0];
  expect(outcome?.status).toBe('failed');
  if (outcome?.status === 'failed') expect(outcome.outcome).toBe('not-applied');
  expect(calls.every((call) => !call.args?.includes('--request'))).toBe(true);
});
