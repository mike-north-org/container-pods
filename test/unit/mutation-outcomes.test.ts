/** Mutation failures distinguish dispatch refusal, completed failure and lost replies. */
import { expect, it } from 'vitest';
import { createLxdDriver } from '../../src/lxd-driver.js';
import { createBareLinuxDriver, createBareMacosDriver } from '../../src/bare-driver.js';
import { MutationError } from '../../src/mutation-error.js';
import { classifyInvocation, markLibraryError } from '../../src/invocation-boundary.js';
import { parseApplyRequest } from '../../src/settings.js';
import { applyCpuWeight } from '../../src/lxd/cpu-weight.js';
import { FakeLxd } from '../support/fake-lxd.js';
import type { Exec } from '../../src/exec.js';
import { StartRefusedError } from '../../src/lxd-driver.js';
import { LxdInventoryError } from '../../src/lxd/inventory.js';
import { BareJournalError, BareLockError, BarePythonVersionError } from '../../src/bare/error.js';

it('classifies ambient mutation dispatch and keeps caller errors as causes', async () => {
  const cause = new Error('ambient provider sentinel');
  const requests: string[] = [];
  const driver = createLxdDriver({
    connection: { kind: 'ambient-cli' },
    canStart: () => true,
    exec: (request) => {
      requests.push(request.command);
      return Promise.reject(cause);
    },
  });
  await expect(driver.forceStop('pod')).rejects.toMatchObject({
    outcome: 'indeterminate',
    message: 'Mutation failed',
    cause,
  });
  expect(requests).toEqual(['lxc']);
});

it('classifies an ambient start fence refusal before dispatch', async () => {
  let calls = 0;
  const driver = createLxdDriver({
    connection: { kind: 'ambient-cli' },
    canStart: () => false,
    exec: () => {
      calls++;
      return Promise.reject(new Error('unexpected'));
    },
  });
  await expect(driver.start('pod')).rejects.toMatchObject({
    name: 'StartRefusedError',
    outcome: 'not-applied',
  });
  expect(calls).toBe(0);
});

it('preserves a locally constructed inventory error on a pre-dispatch identity read', async () => {
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: () => Promise.resolve({ exitCode: 0, signal: null, stdout: '{}', stderr: '' }),
  });
  const failure: unknown = await driver
    .forceStop('pod', { expectedInstanceId: 'id' })
    .catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(LxdInventoryError);
  expect(failure).toMatchObject({ name: 'LxdInventoryError', outcome: 'not-applied' });
});

it('wraps a caller-owned typed error from the mutating executor without annotating it', async () => {
  const cause = new BareLockError('/caller/lock');
  const driver = createBareLinuxDriver({
    python: '/python',
    root: '/pods',
    startFence: () => true,
    exec: () => Promise.reject(cause),
  });
  const failure: unknown = await driver.forceStop('pod').catch((error: unknown) => error);
  expect(failure).toMatchObject({ name: 'MutationError', outcome: 'indeterminate', cause });
  expect('outcome' in cause).toBe(false);
});

it('wraps a caller-owned typed error from a pre-dispatch observation', async () => {
  const cause = new BareLockError('/caller/lock');
  const driver = createBareLinuxDriver({
    python: '/python',
    root: '/pods',
    startFence: () => true,
    exec: () => Promise.reject(cause),
  });
  const failure: unknown = await driver.start('pod').catch((error: unknown) => error);
  expect(failure).toMatchObject({ name: 'MutationError', outcome: 'not-applied', cause });
  expect('outcome' in cause).toBe(false);
});

it('wraps a caller-owned LXD typed error from a pre-dispatch observation', async () => {
  const cause = new StartRefusedError('caller');
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: () => Promise.reject(cause),
  });
  const failure: unknown = await driver.forceStop('pod').catch((error: unknown) => error);
  expect(failure).toMatchObject({ name: 'MutationError', outcome: 'not-applied', cause });
  expect('outcome' in cause).toBe(false);
});

it.each(['lxd', 'bare'] as const)(
  'wraps a caller-owned typed error from the %s start fence',
  async (kind) => {
    const cause = new StartRefusedError('caller');
    const fence = () => {
      throw cause;
    };
    const exec = () => Promise.reject(new Error('unexpected'));
    const driver =
      kind === 'lxd'
        ? createLxdDriver({ project: 'default', canStart: fence, exec })
        : createBareLinuxDriver({ python: '/python', root: '/pods', startFence: fence, exec });
    const failure: unknown = await driver.start('pod').catch((error: unknown) => error);
    expect(failure).toMatchObject({ name: 'MutationError', outcome: 'not-applied', cause });
    expect('outcome' in cause).toBe(false);
  },
);

it.each(['lxd', 'bare'] as const)(
  'wraps a caller-owned typed error from a %s options getter',
  async (kind) => {
    const cause = new StartRefusedError('caller');
    const exec = () => Promise.reject(new Error('unexpected'));
    const driver =
      kind === 'lxd'
        ? createLxdDriver({ project: 'default', canStart: () => true, exec })
        : createBareLinuxDriver({ python: '/python', root: '/pods', startFence: () => true, exec });
    const options = {
      get expectedInstanceId(): string {
        throw cause;
      },
    };
    const failure: unknown = await driver
      .forceStop('pod', options)
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({ name: 'MutationError', outcome: 'not-applied', cause });
    expect('outcome' in cause).toBe(false);
  },
);

it('wraps an error proxy that conceals the assigned outcome', async () => {
  const target = new Error('proxy');
  const proxy = new Proxy(target, {
    get(object, key, receiver) {
      return key === 'outcome' ? undefined : (Reflect.get(object, key, receiver) as unknown);
    },
  });
  const classified: unknown = await classifyInvocation(
    'proxy',
    async (boundary) => {
      await boundary.dispatch(() => Promise.resolve());
      throw proxy;
    },
    (value): value is Error => value === proxy,
  ).catch((error: unknown) => error);
  expect(classified).toBeInstanceOf(MutationError);
  expect(classified).toMatchObject({ outcome: 'indeterminate', cause: proxy });
});

it('wraps a frozen executor error and marks the dispatched write indeterminate', async () => {
  const original = Object.freeze(new Error('connection lost'));
  let writes = 0;
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: lxdWriteBoundary(() => {
      writes++;
      return Promise.reject(original);
    }),
  });
  const error: unknown = await driver.forceStop('pod').catch((caught: unknown) => caught);
  expect(writes).toBe(1);
  expect(error).toBeInstanceOf(MutationError);
  expect(error).toMatchObject({ outcome: 'indeterminate', cause: original });
});

it('wraps a non-extensible typed error from a public options getter', async () => {
  const original = Object.preventExtensions(new TypeError('unavailable'));
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: () => Promise.reject(new Error('unexpected')),
  });
  const options = {
    get expectedInstanceId(): string {
      throw original;
    },
  };
  const error: unknown = await driver.forceStop('pod', options).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(MutationError);
  expect(error).toMatchObject({ outcome: 'not-applied', cause: original });
});

it('preserves the LXD metadata executor error without rewriting it', async () => {
  const original = new Error('provider diagnostic secret-value');
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: () => Promise.reject(original),
  });
  const error: unknown = await driver
    .setMetadata('pod', { 'user.key': 'secret-value' })
    .catch((caught: unknown) => caught);
  expect(error).toMatchObject({ cause: original, message: 'Mutation failed' });
  expect(original.message).toContain('provider diagnostic');
  expect(original.message).toContain('secret-value');
  expect(error).toMatchObject({ outcome: 'indeterminate' });
});

it('omits a submitted bare setting echoed in a helper diagnostic', async () => {
  const driver = createBareLinuxDriver({
    python: '/python',
    root: '/pods',
    startFence: () => true,
    exec: () => Promise.resolve({ exitCode: 1, signal: null, stdout: '', stderr: 'setting=19' }),
  });
  const request = parseApplyRequest({ nice: { action: 'set', value: 19 } });
  if (!request.ok) throw new Error(request.error);
  const error: unknown = await driver
    .apply('pod', request.value)
    .catch((caught: unknown) => caught);
  expect(error).toMatchObject({ outcome: 'indeterminate' });
  expect(String(error)).not.toContain('19');
});

it('classifies a library error in place without changing its cause or stack', async () => {
  const cause = new Error('inner');
  const original = markLibraryError(new Error('outer', { cause }));
  const stack = original.stack;
  const classified: unknown = await classifyInvocation(
    'library',
    async (boundary) => {
      await boundary.dispatch(() => Promise.resolve());
      throw original;
    },
    (value): value is Error => value === original,
  ).catch((error: unknown) => error);
  expect(classified).toBe(original);
  expect(original.cause).toBe(cause);
  expect(original.stack).toBe(stack);
  expect(Object.getOwnPropertyDescriptor(original, 'outcome')).toMatchObject({
    value: 'indeterminate',
    enumerable: false,
    writable: false,
  });
});

it('does not rewrite an error classified by another invocation', async () => {
  const original = markLibraryError(new Error('shared'));
  await classifyInvocation(
    'first',
    async (boundary) => {
      await boundary.dispatch(() => Promise.resolve());
      throw original;
    },
    (value): value is Error => value === original,
  ).catch(() => undefined);
  const next: unknown = await classifyInvocation(
    'second',
    () => Promise.reject(original),
    (value): value is Error => value === original,
  ).catch((error: unknown) => error);
  expect(next).toMatchObject({ outcome: 'not-applied', cause: original });
  expect(original).toMatchObject({ outcome: 'indeterminate' });
});

it.each(['journal', 'version'] as const)(
  'preserves a %s error from the bare start observation',
  async (kind) => {
    const calls: string[] = [];
    const driver = createBareLinuxDriver({
      python: '/python',
      root: '/pods',
      startFence: () => true,
      exec: (request) => {
        calls.push(request.args?.[5] ?? '');
        return Promise.resolve(
          kind === 'journal'
            ? { exitCode: 1, signal: null, stdout: 'journal-error\n', stderr: '' }
            : { exitCode: 78, signal: null, stdout: 'python-version:3.11.0\n', stderr: '' },
        );
      },
    });
    const error: unknown = await driver.start('pod').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(kind === 'journal' ? BareJournalError : BarePythonVersionError);
    expect(error).toMatchObject({
      name: kind === 'journal' ? 'BareJournalError' : 'BarePythonVersionError',
      path: kind === 'journal' ? '/pods/.container-pods-pod.stage' : '/python',
      outcome: 'not-applied',
    });
    expect(calls).toEqual(['read']);
  },
);

it.each(['journal', 'version'] as const)(
  'preserves a %s error from bare import continuation',
  async (kind) => {
    const calls: string[] = [];
    const driver = createBareLinuxDriver({
      python: '/python',
      root: '/pods',
      startFence: () => true,
      exec: (request) => {
        const operation = request.args?.[5] ?? '';
        calls.push(operation);
        if (operation === 'prepare-import')
          return Promise.resolve({
            exitCode: 0,
            signal: null,
            stdout: 'running\n"id"\n',
            stderr: '',
          });
        return Promise.resolve(
          kind === 'journal'
            ? { exitCode: 1, signal: null, stdout: 'journal-error\n', stderr: '' }
            : { exitCode: 78, signal: null, stdout: 'python-version:3.11.0\n', stderr: '' },
        );
      },
    });
    const error: unknown = await driver
      .import('/archive', 'pod', '/pods')
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(kind === 'journal' ? BareJournalError : BarePythonVersionError);
    expect(error).toMatchObject({
      name: kind === 'journal' ? 'BareJournalError' : 'BarePythonVersionError',
      path: kind === 'journal' ? '/pods/.container-pods-pod.stage' : '/python',
      outcome: 'indeterminate',
    });
    expect(calls).toEqual(['prepare-import', 'finish-import']);
  },
);

it.each(['journal', 'version'] as const)(
  'preserves a %s error from bare restart continuation',
  async (kind) => {
    const calls: string[] = [];
    const driver = createBareLinuxDriver({
      python: '/python',
      root: '/pods',
      startFence: () => true,
      exec: (request) => {
        const operation = request.args?.[5] ?? '';
        calls.push(operation);
        if (operation === 'prepare-restart')
          return Promise.resolve({ exitCode: 0, signal: null, stdout: '"id"', stderr: '' });
        return Promise.resolve(
          kind === 'journal'
            ? { exitCode: 1, signal: null, stdout: 'journal-error\n', stderr: '' }
            : { exitCode: 78, signal: null, stdout: 'python-version:3.11.0\n', stderr: '' },
        );
      },
    });
    const error: unknown = await driver.restart('pod').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(kind === 'journal' ? BareJournalError : BarePythonVersionError);
    expect(error).toMatchObject({
      name: kind === 'journal' ? 'BareJournalError' : 'BarePythonVersionError',
      path: kind === 'journal' ? '/pods/.container-pods-pod.stage' : '/python',
      outcome: 'indeterminate',
    });
    expect(calls).toEqual(['prepare-restart', 'finish-restart']);
  },
);

it('retains the bare lock class when a later settings write fails', async () => {
  let writes = 0;
  const driver = createBareMacosDriver({
    python: '/python',
    root: '/pods',
    startFence: () => true,
    exec: () =>
      Promise.resolve(
        ++writes === 1
          ? { exitCode: 0, signal: null, stdout: '', stderr: '' }
          : { exitCode: 1, signal: null, stdout: 'lock-error\n', stderr: '' },
      ),
  });
  const request = parseApplyRequest({
    extensions: { darwinBackground: { action: 'set', value: true } },
    nice: { action: 'set', value: 1 },
  });
  if (!request.ok) throw new Error(request.error);
  const error: unknown = await driver
    .apply('pod', request.value)
    .catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(BareLockError);
  expect(error).toMatchObject({
    name: 'BareLockError',
    outcome: 'indeterminate',
    path: '/pods/.container-pods-pod.lock',
  });
});

it.each(['lxd', 'bare'] as const)(
  'preserves StartRefusedError across %s fenced calls',
  async (kind) => {
    const exec: Exec = () => Promise.reject(new Error('unexpected executor call'));
    const driver =
      kind === 'lxd'
        ? createLxdDriver({ project: 'default', canStart: () => false, exec })
        : createBareLinuxDriver({
            python: '/python',
            root: '/pods',
            startFence: () => false,
            exec,
          });
    for (const call of [() => driver.start('pod'), () => driver.launch('/image', 'pod')]) {
      const error: unknown = await call().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(StartRefusedError);
      expect(error).toMatchObject({ name: 'StartRefusedError', outcome: 'not-applied' });
    }
  },
);

it.each([
  'create',
  'launch',
  'start',
  'stop',
  'forceStop',
  'restart',
  'remove',
  'forceRemove',
  'setMetadata',
  'export',
  'import',
] as const)('preserves BareLockError for %s', async (operation) => {
  const driver = createBareLinuxDriver({
    python: '/python',
    root: '/pods',
    startFence: () => true,
    exec: () => Promise.resolve({ exitCode: 1, signal: null, stdout: 'lock-error\n', stderr: '' }),
  });
  const calls = {
    create: () => driver.create('/image', 'pod'),
    launch: () => driver.launch('/image', 'pod'),
    start: () => driver.start('pod'),
    stop: () => driver.stop('pod', { timeoutSeconds: 1 }),
    forceStop: () => driver.forceStop('pod'),
    restart: () => driver.restart('pod'),
    remove: () => driver.remove('pod'),
    forceRemove: () => driver.forceRemove('pod'),
    setMetadata: () => driver.setMetadata('pod', { key: 'value' }),
    export: () => driver.export('pod', '/archive'),
    import: () => driver.import('/archive', 'pod', '/pods'),
  };
  const error: unknown = await calls[operation]().catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(BareLockError);
  expect(error).toMatchObject({
    name: 'BareLockError',
    path: '/pods/.container-pods-pod.lock',
    outcome: operation === 'start' ? 'not-applied' : 'indeterminate',
  });
});

it('preserves the start refusal class after a running bare import is prepared', async () => {
  const calls: string[] = [];
  const driver = createBareLinuxDriver({
    python: '/python',
    root: '/pods',
    startFence: () => false,
    exec: (request) => {
      const operation = request.args?.[5] ?? '';
      calls.push(operation);
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stderr: '',
        stdout: operation === 'prepare-import' ? 'running\n"id"\n' : '',
      });
    },
  });
  const error: unknown = await driver
    .import('/archive', 'pod', '/pods')
    .catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(StartRefusedError);
  expect(error).toMatchObject({ name: 'StartRefusedError', outcome: 'indeterminate' });
  expect(calls).toEqual(['prepare-import', 'finish-import']);
});

it('preserves the lock receipt and path during the bare start observation', async () => {
  const calls: string[] = [];
  const driver = createBareLinuxDriver({
    python: '/python',
    root: '/pods',
    startFence: () => true,
    exec: (request) => {
      calls.push(request.args?.[5] ?? '');
      return Promise.resolve({ exitCode: 1, signal: null, stdout: 'lock-error\n', stderr: '' });
    },
  });
  await expect(driver.start('pod')).rejects.toMatchObject({
    name: 'BareLockError',
    path: '/pods/.container-pods-pod.lock',
    outcome: 'not-applied',
  });
  expect(calls).toEqual(['read']);
});

it.each(['lxd', 'bare'] as const)(
  'preserves the caller executor error for %s metadata',
  async (kind) => {
    const cause = new Error('provider diagnostic secret-value');
    const exec: Exec = () => Promise.reject(cause);
    const driver =
      kind === 'lxd'
        ? createLxdDriver({ project: 'default', canStart: () => true, exec })
        : createBareLinuxDriver({ python: '/python', root: '/pods', startFence: () => true, exec });
    const error: unknown = await driver
      .setMetadata('pod', { 'user.key': 'secret-value' })
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ outcome: 'indeterminate' });
    expect((error as Error).cause).toBe(cause);
    expect(String(error)).not.toContain('secret-value');
    expect(cause.message).toBe('provider diagnostic secret-value');
  },
);

/** Supply connection observations while exercising the actual write request. */
function lxdWriteBoundary(write: Exec): Exec {
  const host = new FakeLxd('default');
  return (request) =>
    request.command === 'curl' && request.args?.includes('PUT')
      ? write(request)
      : host.exec(request);
}

it('classifies invalid LXD metadata before an executor call', async () => {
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
    driver.setMetadata('pod', { '=invalid': 'value' } as Record<string, string>),
  ).rejects.toMatchObject({
    outcome: 'not-applied',
  });
  expect(calls).toBe(0);
});

it('classifies invalid public device input before dispatch', async () => {
  let calls = 0;
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: () => {
      calls++;
      return Promise.reject(new Error('unexpected'));
    },
  });
  await expect(driver.addProxyDevice('pod', 'web', 0)).rejects.toMatchObject({
    outcome: 'not-applied',
  });
  expect(calls).toBe(0);
});

it('classifies invalid address input before a pin request', async () => {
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
    driver.pinIPv4('pod', { device: 'eth0', address: 'not-an-ip' }),
  ).rejects.toMatchObject({ outcome: 'not-applied' });
  expect(calls).toBe(0);
});

it('classifies a lost device creation reply at its write boundary', async () => {
  const cause = new Error('device reply lost');
  let calls = 0;
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: (request) => {
      expect(request.args).toContain('add');
      calls++;
      return Promise.reject(cause);
    },
  });
  await expect(driver.addTunDevice('pod')).rejects.toMatchObject({
    outcome: 'indeterminate',
    cause,
  });
  expect(calls).toBe(1);
});

it('classifies a lost LXD archive publication reply', async () => {
  const cause = new Error('archive reply lost');
  let calls = 0;
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: (request) => {
      expect(request.command).toBe('sh');
      calls++;
      return Promise.reject(cause);
    },
  });
  await expect(driver.export('pod', '/tmp/archive')).rejects.toMatchObject({
    outcome: 'indeterminate',
    cause,
  });
  expect(calls).toBe(1);
});

it('classifies a lost bare archive publication reply', async () => {
  const cause = new Error('archive reply lost');
  const calls: string[] = [];
  const driver = createBareLinuxDriver({
    python: '/python',
    root: '/pods',
    startFence: () => true,
    exec: (request) => {
      calls.push(request.args?.[5] ?? '');
      return Promise.reject(cause);
    },
  });
  await expect(driver.export('pod', '/tmp/archive')).rejects.toMatchObject({
    outcome: 'indeterminate',
    cause,
  });
  expect(calls).toEqual(['export']);
});

it('classifies a lost bare metadata write response', async () => {
  const cause = new Error('metadata reply lost');
  const calls: string[] = [];
  const driver = createBareLinuxDriver({
    python: '/python',
    root: '/pods',
    startFence: () => true,
    exec: (request) => {
      calls.push(request.args?.[5] ?? '');
      return Promise.reject(cause);
    },
  });
  await expect(driver.setMetadata('pod', { key: 'value' })).rejects.toMatchObject({
    outcome: 'indeterminate',
    cause,
  });
  expect(calls).toEqual(['metadata']);
});

it.each(['lxd', 'bare'] as const)(
  'classifies cancellation at the %s stop write boundary',
  async (kind) => {
    const cause = new DOMException('client aborted', 'AbortError');
    let calls = 0;
    const exec = (request: import('../../src/exec.js').ExecRequest) => {
      if (kind === 'lxd') expect(request.args).toContain('PUT');
      else expect(request.args?.[5]).toBe('stop');
      calls++;
      return Promise.reject(cause);
    };
    const driver =
      kind === 'lxd'
        ? createLxdDriver({
            project: 'default',
            canStart: () => true,
            exec: lxdWriteBoundary(exec),
          })
        : createBareLinuxDriver({ python: '/python', root: '/pods', startFence: () => true, exec });
    const error: unknown = await driver.forceStop('pod').catch((caught: unknown) => caught);
    expect(error).toMatchObject({ outcome: 'indeterminate' });
    expect((error as Error).cause).toBe(cause);
    expect(calls).toBe(1);
  },
);

it('retains an unrenderable executor rejection without changing its outcome', async () => {
  const rejection: unknown = Object.create(null);
  const error: unknown = await classifyInvocation('opaque', (boundary) =>
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
    boundary.dispatch(() => Promise.reject(rejection)),
  ).catch((failure: unknown) => failure);
  expect(error).toMatchObject({ outcome: 'indeterminate', cause: rejection });
});

it('keeps an unrenderable rejection from the actual LXD stop request', async () => {
  const rejection: unknown = Object.create(null);
  let writes = 0;
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: lxdWriteBoundary((request) => {
      expect(request.args).toContain('PUT');
      writes++;
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
      return Promise.reject(rejection);
    }),
  });
  await expect(driver.forceStop('pod')).rejects.toMatchObject({
    outcome: 'indeterminate',
    cause: rejection,
  });
  expect(writes).toBe(1);
});

it('keeps a proxy rejection that throws during type inspection at the LXD write boundary', async () => {
  const cause: unknown = new Proxy(
    {},
    {
      getPrototypeOf() {
        throw new Error('inspection failed');
      },
    },
  );
  let writes = 0;
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: lxdWriteBoundary(() => {
      writes++;
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
      return Promise.reject(cause);
    }),
  });
  const error: unknown = await driver.forceStop('pod').catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(MutationError);
  expect((error as MutationError).outcome).toBe('indeterminate');
  expect((error as MutationError).cause).toBe(cause);
  expect(writes).toBe(1);
});

it.each([undefined, { expectedInstanceId: 'id' }])(
  'retains an uninspectable preflight rejection as the not-applied cause with %s',
  async (options) => {
    const cause: unknown = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('inspection failed');
        },
      },
    );
    let calls = 0;
    const driver = createLxdDriver({
      project: 'default',
      canStart: () => true,
      exec: () => {
        calls++;
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
        return Promise.reject(cause);
      },
    });
    const error: unknown = await driver.start('pod', options).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(MutationError);
    expect((error as MutationError).outcome).toBe('not-applied');
    expect((error as MutationError).cause).toBe(cause);
    expect(calls).toBe(1);
  },
);

it('keeps an unrenderable rejection from the actual bare stop request', async () => {
  const rejection: unknown = Object.create(null);
  const calls: string[] = [];
  const driver = createBareLinuxDriver({
    python: '/python',
    root: '/pods',
    startFence: () => true,
    exec: (request) => {
      calls.push(request.args?.[5] ?? '');
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
      return Promise.reject(rejection);
    },
  });
  await expect(driver.forceStop('pod')).rejects.toMatchObject({
    outcome: 'indeterminate',
    cause: rejection,
  });
  expect(calls).toEqual(['stop']);
});

it('does not copy private-field library error instances', async () => {
  class PrivateError extends Error {
    #detail = 'original';
    detail() {
      return this.#detail;
    }
  }
  const cause = markLibraryError(new PrivateError('failure'));
  const error: unknown = await classifyInvocation(
    'private',
    async (boundary) => {
      await boundary.dispatch(() => Promise.resolve());
      throw cause;
    },
    (value): value is PrivateError => value === cause,
  ).catch((failure: unknown) => failure);
  expect(error).toBe(cause);
  expect(cause.detail()).toBe('original');
});

it('classifies validation before an LXD create as not applied', async () => {
  let calls = 0;
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: () => {
      calls++;
      return Promise.reject(new Error('unexpected'));
    },
  });
  await expect(driver.create('', 'pod')).rejects.toMatchObject({ outcome: 'not-applied' });
  expect(calls).toBe(0);
});

it('classifies invalid LXD apply input before dispatch', async () => {
  let calls = 0;
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: () => {
      calls++;
      return Promise.reject(new Error('unexpected'));
    },
  });
  const parsed = parseApplyRequest({ nice: { action: 'clear' } });
  if (!parsed.ok) throw new Error(parsed.error);
  await expect(driver.apply('../invalid', parsed.value)).rejects.toMatchObject({
    outcome: 'not-applied',
  });
  expect(calls).toBe(0);
});

it('classifies a CPU settings observation failure before any write', async () => {
  const cause = new Error('inventory unavailable');
  let writes = 0;
  await expect(
    classifyInvocation('cpu', () =>
      applyCpuWeight(
        () => Promise.reject(new Error('unexpected')),
        'default',
        'pod',
        { action: 'set', value: 500 },
        () => Promise.reject(cause),
        () => {
          writes++;
          return Promise.resolve('written');
        },
        () => Promise.resolve(undefined),
        () => Promise.resolve(undefined),
      ),
    ),
  ).rejects.toMatchObject({ outcome: 'not-applied', cause });
  expect(writes).toBe(0);
});

it('classifies a previously classified CPU observation failure by this call', async () => {
  const prior = new MutationError('indeterminate', 'observation failed');
  await expect(
    classifyInvocation('cpu', () =>
      applyCpuWeight(
        () => Promise.reject(new Error('unexpected')),
        'default',
        'pod',
        { action: 'set', value: 500 },
        () => Promise.reject(prior),
        () => Promise.resolve('written'),
        () => Promise.resolve(undefined),
        () => Promise.resolve(undefined),
      ),
    ),
  ).rejects.toMatchObject({ outcome: 'not-applied', cause: prior });
  expect(prior.outcome).toBe('indeterminate');
});

it('classifies an unstructured LXD create exit and preserves provider diagnostics', async () => {
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: () =>
      Promise.resolve({ exitCode: 1, signal: null, stdout: '', stderr: 'provider refused' }),
  });
  await expect(driver.create('image', 'pod')).rejects.toMatchObject({
    outcome: 'indeterminate',
    providerDiagnostic: 'provider refused',
  });
});

it('classifies an executor rejection during LXD create as indeterminate', async () => {
  const cause = new Error('connection lost');
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: () => Promise.reject(cause),
  });
  await expect(driver.create('image', 'pod')).rejects.toMatchObject({
    outcome: 'indeterminate',
    cause,
  });
});

it('classifies a refused launch before dispatch', async () => {
  let calls = 0;
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => false,
    exec: () => {
      calls++;
      return Promise.reject(new Error('unexpected'));
    },
  });
  await expect(driver.launch('image', 'pod')).rejects.toMatchObject({ outcome: 'not-applied' });
  expect(calls).toBe(0);
});

it('does not inherit the classification of a fence failure from another operation', async () => {
  const prior = new MutationError('indeterminate', 'earlier operation');
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => {
      throw prior;
    },
    exec: () => Promise.reject(new Error('unexpected')),
  });
  await expect(driver.launch('image', 'pod')).rejects.toMatchObject({
    outcome: 'not-applied',
    cause: prior,
  });
  expect(prior.outcome).toBe('indeterminate');
});

it('does not inherit a prior classification from a read before an LXD start', async () => {
  const prior = new MutationError('failed', 'inventory failure');
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: () => Promise.reject(prior),
  });
  await expect(driver.start('pod')).rejects.toMatchObject({ outcome: 'not-applied', cause: prior });
  expect(prior.outcome).toBe('failed');
});

it.each(['lxd', 'bare'] as const)(
  'does not inherit an outcome from a %s identity options getter',
  async (kind) => {
    const prior = new MutationError('failed', 'earlier operation');
    let calls = 0;
    const exec = () => {
      calls++;
      return Promise.reject(new Error('unexpected'));
    };
    const driver =
      kind === 'lxd'
        ? createLxdDriver({ project: 'default', canStart: () => true, exec })
        : createBareLinuxDriver({ python: '/python', root: '/pods', startFence: () => true, exec });
    const options = {
      get expectedInstanceId(): string {
        throw prior;
      },
    };
    await expect(driver.forceStop('pod', options)).rejects.toMatchObject({
      outcome: 'not-applied',
      cause: prior,
    });
    expect(prior).toMatchObject({ outcome: 'failed' });
    expect(calls).toBe(0);
  },
);

it.each(['lxd', 'bare'] as const)(
  'does not trust a fresh error thrown by a %s options getter',
  async (kind) => {
    let thrown: MutationError | undefined;
    const exec = () => Promise.reject(new Error('unexpected dispatch'));
    const driver =
      kind === 'lxd'
        ? createLxdDriver({ project: 'default', canStart: () => true, exec })
        : createBareLinuxDriver({ python: '/python', root: '/pods', startFence: () => true, exec });
    const options = {
      get expectedInstanceId(): string {
        thrown = new MutationError('indeterminate', 'other call');
        throw thrown;
      },
    };
    const error: unknown = await driver
      .forceStop('pod', options)
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ outcome: 'not-applied' });
    expect(error).toMatchObject({ cause: thrown });
  },
);

it('keeps an uninspectable rejection from a bare admission fence', async () => {
  const cause: unknown = new Proxy(
    {},
    {
      getPrototypeOf() {
        throw new Error('inspection failed');
      },
    },
  );
  const driver = createBareLinuxDriver({
    python: '/python',
    root: '/pods',
    startFence: () => {
      throw cause;
    },
    exec: () => Promise.reject(new Error('unexpected')),
  });
  const error: unknown = await driver.start('pod').catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(MutationError);
  expect((error as MutationError).outcome).toBe('not-applied');
  expect((error as MutationError).cause).toBe(cause);
});

it('isolates classifications of overlapping LXD calls', async () => {
  let rejectWrite!: (error: Error) => void;
  let reached!: () => void;
  const dispatched = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: lxdWriteBoundary(() => {
      reached();
      return new Promise((_resolve, reject) => {
        rejectWrite = reject;
      });
    }),
  });
  const other = new MutationError('failed', 'other invocation');
  const options = {
    get expectedInstanceId(): string {
      throw other;
    },
  };
  const write = driver.forceStop('pod');
  const before = driver.forceStop('pod', options);
  const beforeAssertion = expect(before).rejects.toMatchObject({
    outcome: 'not-applied',
    cause: other,
  });
  const writeAssertion = expect(write).rejects.toMatchObject({
    outcome: 'indeterminate',
    cause: other,
  });
  await dispatched;
  rejectWrite(other);
  await Promise.all([beforeAssertion, writeAssertion]);
  expect(other.outcome).toBe('failed');
});

it('retains the original rejection from a bare start preflight', async () => {
  const cause = new MutationError('failed', 'another operation');
  const calls: string[] = [];
  const driver = createBareLinuxDriver({
    python: '/python',
    root: '/pods',
    startFence: () => true,
    exec: (request) => {
      calls.push(request.args?.[5] ?? '');
      return Promise.reject(cause);
    },
  });
  await expect(driver.start('pod')).rejects.toMatchObject({ outcome: 'not-applied', cause });
  expect(calls).toEqual(['read']);
});

it.each([
  {
    outcome: 'indeterminate',
    result: { exitCode: 1, signal: null, stdout: '', stderr: 'refused' },
  },
  { outcome: 'indeterminate', result: undefined },
] as const)('classifies an LXD stop request as $outcome', async ({ outcome, result }) => {
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: lxdWriteBoundary(() =>
      result ? Promise.resolve(result) : Promise.reject(new Error('lost reply')),
    ),
  });
  await expect(driver.forceStop('pod')).rejects.toMatchObject({ outcome });
});

it('reports a lost bare setting reply as indeterminate', async () => {
  const request = parseApplyRequest({ nice: { action: 'set', value: 5 } });
  if (!request.ok) throw new Error(request.error);
  const driver = createBareLinuxDriver({
    python: '/python',
    root: '/pods',
    startFence: () => true,
    exec: () => Promise.reject(new Error('lost setting reply')),
  });
  await expect(driver.apply('pod', request.value)).rejects.toMatchObject({
    outcome: 'indeterminate',
    cause: { message: 'lost setting reply' },
  });
});

it('classifies a bare start fence refusal before dispatch', async () => {
  let calls = 0;
  const driver = createBareLinuxDriver({
    python: '/python',
    root: '/pods',
    startFence: () => false,
    exec: () => {
      calls++;
      return Promise.reject(new Error('unexpected'));
    },
  });
  await expect(driver.start('pod')).rejects.toMatchObject({ outcome: 'not-applied' });
  expect(calls).toBe(0);
});

it.each([
  { receipt: 'lock-refused', outcome: 'failed' },
  { receipt: 'lock-error', outcome: 'indeterminate' },
] as const)('classifies bare $receipt at the stop boundary', async ({ receipt, outcome }) => {
  const calls: string[] = [];
  const driver = createBareLinuxDriver({
    python: '/python',
    root: '/pods',
    startFence: () => true,
    exec: (request) => {
      calls.push(request.args?.[5] ?? '');
      return Promise.resolve({ exitCode: 1, signal: null, stdout: `${receipt}\n`, stderr: '' });
    },
  });
  await expect(driver.forceStop('pod')).rejects.toMatchObject({
    outcome,
    name: 'BareLockError',
    path: '/pods/.container-pods-pod.lock',
  });
  expect(calls).toEqual(['stop']);
});

it.each([
  {
    outcome: 'indeterminate',
    result: { exitCode: 1, signal: null, stdout: '', stderr: 'refused' },
  },
  { outcome: 'indeterminate', result: undefined },
] as const)('classifies a bare stop request as $outcome', async ({ outcome, result }) => {
  const driver = createBareLinuxDriver({
    python: '/python',
    root: '/pods',
    startFence: () => true,
    exec: () => (result ? Promise.resolve(result) : Promise.reject(new Error('lost reply'))),
  });
  await expect(driver.forceStop('pod')).rejects.toMatchObject({ outcome });
});
