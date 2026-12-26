import { describe, expect, it } from 'vitest';
import type { Exec, ExecRequest } from '../../src/exec.js';
import { createBareLinuxDriver, createBareMacosDriver } from '../../src/bare-driver.js';
import { PodReplacedError, StartRefusedError } from '../../src/pod-driver.js';
import { BareStorageError, BareUnsupportedError } from '../../src/bare/error.js';
import { parseApplyRequest } from '../../src/settings.js';

const success = { exitCode: 0, signal: null, stdout: '', stderr: '' };
const python = '/test/bin/python';

it('refuses legacy bare start without calling an offline executor', async () => {
  const driver = createBareLinuxDriver({
    python,
    root: '/pods',
    startFence: () => false,
    exec: () => {
      throw new Error('offline');
    },
  });
  await expect(driver.start('work')).rejects.toBeInstanceOf(StartRefusedError);
});

it('captures the expected identity before awaiting the first bare check', async () => {
  let release!: () => void;
  let reached!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const entered = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const calls: ExecRequest[] = [];
  const driver = createBareLinuxDriver({
    python,
    root: '/pods',
    startFence: () => true,
    exec: async (call) => {
      calls.push(call);
      if (call.args?.[5] === 'identity-check') {
        reached();
        await gate;
      }
      return success;
    },
  });
  const options = { expectedInstanceId: 'first' };
  const starting = driver.start('work', options);
  await entered;
  options.expectedInstanceId = 'second';
  release();
  await starting;
  expect(calls.find((call) => call.args?.[5] === 'start')?.args).toContain('expected:first');
});

it.each(['pause', 'resume'] as const)(
  'rejects an invalid name before conditional %s',
  async (operation) => {
    const calls: ExecRequest[] = [];
    const driver = createBareLinuxDriver({
      python,
      root: '/pods',
      startFence: () => true,
      exec: (call) => {
        calls.push(call);
        return Promise.resolve(success);
      },
    });
    await expect(driver[operation]('../bad', { expectedInstanceId: 'old' })).rejects.toThrow();
    expect(calls).toEqual([]);
  },
);

it.each([
  'start',
  'stop',
  'forceStop',
  'restart',
  'pause',
  'resume',
  'remove',
  'forceRemove',
] as const)('propagates the missing pod failure for conditional %s', async (operation) => {
  const driver = createBareLinuxDriver({
    python,
    root: '/pods',
    startFence: () => true,
    exec: () =>
      Promise.resolve({ ...success, exitCode: 1, stderr: 'Bare pod does not exist: work' }),
  });
  const options = { expectedInstanceId: 'old' };
  const action =
    operation === 'stop'
      ? driver.stop('work', { timeoutSeconds: 1, ...options })
      : driver[operation]('work', options);
  await expect(action).rejects.toMatchObject({
    providerDiagnostic: 'Bare pod does not exist: work',
  });
});

it.each([
  'start',
  'stop',
  'forceStop',
  'restart',
  'pause',
  'resume',
  'remove',
  'forceRemove',
] as const)('sends the matching identity to the node for %s', async (operation) => {
  const calls: ExecRequest[] = [];
  const driver = createBareLinuxDriver({
    python,
    root: '/pods',
    startFence: () => true,
    exec: (call) => {
      calls.push(call);
      return Promise.resolve({
        ...success,
        stdout: call.args?.[5] === 'prepare-restart' ? '"selected"\n' : '',
      });
    },
  });
  const options = { expectedInstanceId: 'selected' };
  const action =
    operation === 'stop'
      ? driver.stop('work', { timeoutSeconds: 1, ...options })
      : driver[operation]('work', options);
  if (operation === 'pause' || operation === 'resume')
    await expect(action).rejects.toBeInstanceOf(BareUnsupportedError);
  else await expect(action).resolves.toBeUndefined();
  expect(calls.some((call) => call.args?.includes('expected:selected'))).toBe(true);
});

it.each([
  'start',
  'stop',
  'forceStop',
  'restart',
  'pause',
  'resume',
  'remove',
  'forceRemove',
] as const)('maps a locked identity refusal for %s to the public error', async (operation) => {
  const calls: ExecRequest[] = [];
  const driver = createBareLinuxDriver({
    python,
    root: '/pods',
    startFence: () => true,
    exec: (call) => {
      calls.push(call);
      return Promise.resolve({ ...success, exitCode: 2, stdout: 'replaced:["old",null]\n' });
    },
  });
  const options = { expectedInstanceId: 'old' };
  const action =
    operation === 'stop'
      ? driver.stop('work', { timeoutSeconds: 1, ...options })
      : driver[operation]('work', options);
  await expect(action).rejects.toMatchObject({
    expectedInstanceId: 'old',
    actualInstanceId: undefined,
    outcome: 'not-applied',
  });
  await expect(action).rejects.toBeInstanceOf(PodReplacedError);
  expect(calls[0]?.args).toContain('expected:old');
});

it('supplies the selected identity to the start fence', async () => {
  const observed: unknown[] = [];
  const driver = createBareLinuxDriver({
    exec: () => Promise.resolve(success),
    python,
    root: '/pods',
    startFence: () => true,
    startFenceIdentity: (pod) => {
      observed.push(pod);
      return true;
    },
  });
  await driver.start('work', { expectedInstanceId: 'selected' });
  expect(observed).toEqual([{ name: 'work', instanceId: 'selected' }]);
});

/** Return a parsed request so these tests exercise the public apply boundary. */
function request(input: unknown) {
  const parsed = parseApplyRequest(input);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
}

describe.each([createBareLinuxDriver, createBareMacosDriver])(
  'bare provider refusals',
  (create) => {
    it.each(['', '-pod', 'a/b', 'a.b', 'a b', 'a-', 'a'.repeat(64)])(
      'rejects invalid pod name %j before invoking Exec',
      async (name) => {
        const calls: ExecRequest[] = [];
        const exec: Exec = (request) => {
          calls.push(request);
          return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
        };
        const driver = create({ exec, python, root: '/tmp/pods', startFence: () => true });
        await expect(driver.create('/tmp/image', name)).rejects.toThrow();
        expect(calls).toEqual([]);
      },
    );
    it('rejects an invalid name and unsupported pause without running a command', async () => {
      const calls: ExecRequest[] = [];
      const exec: Exec = (request) => {
        calls.push(request);
        return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
      };
      const driver = create({ exec, python, root: '/tmp/pods', startFence: () => true });
      await expect(driver.create('/tmp/image', '../escape')).rejects.toThrow();
      await expect(driver.pause('pod')).rejects.toBeInstanceOf(BareUnsupportedError);
      await expect(driver.resume('pod')).rejects.toBeInstanceOf(BareUnsupportedError);
      expect(calls).toEqual([]);
    });

    it('rejects relative roots before issuing any command', () => {
      const exec: Exec = () => {
        throw new Error('unexpected command');
      };
      expect(() => create({ exec, python, root: 'relative', startFence: () => true })).toThrow();
      expect(() =>
        create({ exec, python: 'python', root: '/pods', startFence: () => true }),
      ).toThrow();
    });

    it('refuses launch at the fence before issuing any command', async () => {
      const calls: ExecRequest[] = [];
      const exec: Exec = (request) => {
        calls.push(request);
        return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
      };
      const driver = create({ exec, python, root: '/tmp/pods', startFence: () => false });
      await expect(driver.launch('/tmp/image', 'pod')).rejects.toBeInstanceOf(StartRefusedError);
      expect(calls).toEqual([]);
    });

    it('rejects invalid initial metadata before dispatch', async () => {
      const calls: ExecRequest[] = [];
      const exec: Exec = (request) => {
        calls.push(request);
        return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
      };
      const driver = create({ exec, python, root: '/tmp/pods', startFence: () => true });
      await expect(
        driver.create('/tmp/image', 'pod', { metadata: { 'bad=key': 'value' } }),
      ).rejects.toThrow();
      expect(calls).toEqual([]);
    });

    it('captures launch metadata before calling the fence', async () => {
      const calls: ExecRequest[] = [];
      const metadata = { token: 'original' };
      const exec: Exec = (request) => {
        calls.push(request);
        return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
      };
      const driver = create({
        exec,
        python,
        root: '/tmp/pods',
        startFence: () => {
          metadata.token = 'changed';
          return true;
        },
      });
      await driver.launch('/tmp/image', 'pod', { metadata });
      expect(calls[0]?.stdin).toBe('{"token":"original"}');
    });

    it('refuses import into a different root before issuing any command', async () => {
      const calls: ExecRequest[] = [];
      const exec: Exec = (request) => {
        calls.push(request);
        return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
      };
      const driver = create({ exec, python, root: '/tmp/pods', startFence: () => true });
      await expect(driver.import('/tmp/pod.tar', 'pod', '/tmp/other')).rejects.toBeInstanceOf(
        BareStorageError,
      );
      expect(calls).toEqual([]);
    });

    it.each(['relative', '-option', '/tmp/../image'])(
      'rejects an unsafe image path %j before issuing any command',
      async (image) => {
        const calls: ExecRequest[] = [];
        const exec: Exec = (request) => {
          calls.push(request);
          return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
        };
        const driver = create({ exec, python, root: '/tmp/pods', startFence: () => true });
        await expect(driver.create(image, 'pod')).rejects.toThrow();
        expect(calls).toEqual([]);
      },
    );

    it.each(['relative', '-option', '/tmp/../archive'])(
      'rejects an unsafe archive path %j before issuing any command',
      async (archive) => {
        const calls: ExecRequest[] = [];
        const exec: Exec = (request) => {
          calls.push(request);
          return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
        };
        const driver = create({ exec, python, root: '/tmp/pods', startFence: () => true });
        await expect(driver.export('pod', archive)).rejects.toThrow();
        await expect(driver.import(archive, 'pod', '/tmp/pods')).rejects.toThrow();
        expect(calls).toEqual([]);
      },
    );
  },
);

it('refuses inexact settings and namespace lookalikes without a node command', async () => {
  const exec: Exec = () => {
    throw new Error('unexpected command');
  };
  const driver = createBareMacosDriver({ exec, python, root: '/pods', startFence: () => true });
  const result = await driver.apply(
    'work',
    request({
      cpuWeight: { action: 'clear' },
      memoryMax: { action: 'set', value: 4096 },
      nice: { action: 'set', value: 20 },
      extensions: {
        darwinBackground: { action: 'set', value: 1 },
        nice: { action: 'clear' },
        unknown: { action: 'set', value: false },
      },
    }),
  );
  expect(result.cpuWeight?.status).toBe('unsupported');
  expect(result.memoryMax?.status).toBe('unsupported');
  expect(result.nice?.status).toBe('unsupported');
  expect(Object.values(result.extensions ?? {}).map((value) => value?.status)).toEqual([
    'unsupported',
    'unsupported',
    'unsupported',
  ]);
  const linux = createBareLinuxDriver({ exec, python, root: '/pods', startFence: () => true });
  expect(
    (await linux.apply('work', request({ extensions: { darwinBackground: { action: 'clear' } } })))
      .extensions?.darwinBackground?.status,
  ).toBe('unsupported');
  expect(driver.capabilities()).toEqual(['nice', 'darwinBackground']);
  expect(linux.capabilities()).toEqual(['nice']);
});

it('never removes a running workspace without force', async () => {
  const calls: ExecRequest[] = [];
  const driver = createBareLinuxDriver({
    python,
    root: '/pods',
    startFence: () => true,
    exec: (call) => {
      calls.push(call);
      return Promise.resolve({
        ...success,
        exitCode: 1,
        stderr: 'Cannot remove running bare pod',
      });
    },
  });
  await expect(driver.remove('work')).rejects.toMatchObject({
    providerDiagnostic: 'Cannot remove running bare pod',
  });
  expect(calls.map((call) => call.args?.[5])).toEqual(['remove']);
});

it.each(['live', 'unknown'] as const)(
  'reports a pre-effect drain refusal when observation is %s',
  async (reason) => {
    const driver = createBareMacosDriver({
      exec: () =>
        Promise.resolve({
          ...success,
          exitCode: 3,
          stdout: `drain-refused:${JSON.stringify(reason === 'live' ? { status: 'not-drained', pids: [123] } : { status: 'undetermined', reason: 'inspection unavailable' })}\n`,
        }),
      python,
      root: '/pods',
      startFence: () => true,
    });
    await expect(driver.remove('work')).rejects.toMatchObject({
      name: 'BareDrainRefusedError',
      reason,
      outcome: 'not-applied',
      ...(reason === 'unknown' ? { detail: 'inspection unavailable' } : {}),
    });
  },
);

it('reports an unknown drain observation without changing stopped status', async () => {
  const driver = createBareMacosDriver({
    exec: () =>
      Promise.resolve({
        ...success,
        stdout: JSON.stringify({ state: { status: 'stopped', metadata: {} }, drain: null }),
      }),
    python,
    root: '/pods',
    startFence: () => true,
  });
  await expect(driver.get('work')).resolves.toMatchObject({
    status: 'stopped',
    drain: { status: 'undetermined', reason: 'Invalid drain observation' },
  });
});

it.each([
  { status: 'drained', uninspectable: 2 },
  { status: 'not-drained', pids: [123, 456], uninspectable: 1 },
  { status: 'undetermined', reason: 'permission denied' },
] as const)('returns the node drain observation $status', async (observation) => {
  const driver = createBareMacosDriver({
    exec: () =>
      Promise.resolve({
        ...success,
        stdout: JSON.stringify({ state: { status: 'stopped', metadata: {} }, drain: observation }),
      }),
    python,
    root: '/pods',
    startFence: () => true,
  });
  await expect(driver.get('work')).resolves.toMatchObject({ drain: observation });
});

it.each(['[0]', '[]'])('does not accept invalid process identifiers %s', async (pids) => {
  const driver = createBareMacosDriver({
    exec: () =>
      Promise.resolve({
        ...success,
        stdout: `{"state":{"status":"stopped","metadata":{}},"drain":{"status":"not-drained","pids":${pids}}}`,
      }),
    python,
    root: '/pods',
    startFence: () => true,
  });
  await expect(driver.get('work')).resolves.toMatchObject({
    drain: { status: 'undetermined' },
  });
});

it('checks the start fence before opening admission', async () => {
  const exec: Exec = () => Promise.resolve(success);
  const driver = createBareMacosDriver({ exec, python, root: '/pods', startFence: () => false });
  await expect(driver.start('work')).rejects.toBeInstanceOf(StartRefusedError);
  await expect(driver.pendingOperations('work')).resolves.toEqual({ pending: false, skipped: 0 });
});

it('sends no node operation if guest request serialization fails', async () => {
  const operations: (string | undefined)[] = [];
  const driver = createBareLinuxDriver({
    python,
    root: '/pods',
    startFence: () => true,
    exec: (call) => {
      const operation = call.args?.[5];
      operations.push(operation);
      return Promise.resolve({
        ...success,
        stdout: '',
      });
    },
  });
  await expect(
    driver.exec('work', ['/bin/true'], {
      env: {
        get VALUE(): string {
          throw new Error('environment unavailable');
        },
      },
    }),
  ).rejects.toThrow('environment unavailable');
  expect(operations).toEqual([]);
});

it('closes admission before consulting a refusing restart fence', async () => {
  let state = '{"status":"running","metadata":{}}';
  const driver = createBareLinuxDriver({
    python,
    root: '/pods',
    startFence: () => {
      expect(state).toContain('"status":"stopped"');
      return false;
    },
    exec: (call) => {
      if (call.args?.[5] === 'prepare-restart') {
        state = '{"status":"stopped","metadata":{}}';
        return Promise.resolve(success);
      }
      if (call.args?.[5] === 'finish-restart') {
        expect(call.args[10]).toBe('refuse');
        return Promise.resolve(success);
      }
      if (call.args?.[5] === 'read') {
        return Promise.resolve({ ...success, stdout: state });
      }
      if (call.args?.[5] === 'inventory-read') {
        return Promise.resolve({
          ...success,
          stdout: `{"state":${state},"drain":{"status":"drained","uninspectable":0}}`,
        });
      }
      if (call.args?.[5] === 'admit') {
        const input = Buffer.from(call.stdin ?? '');
        const { nonce } = JSON.parse(
          input.subarray(4, 4 + input.readUInt32BE()).toString('utf8'),
        ) as {
          nonce: string;
        };
        const stderr = '\ncontainer-pods-admission:' + nonce + ' stopped\t\n';
        return Promise.resolve({
          ...success,
          exitCode: 1,
          stderr,
          stdoutBytes: Buffer.alloc(0),
          stderrBytes: Buffer.from(stderr),
        });
      }
      throw new Error('unexpected command');
    },
  });
  await expect(driver.restart('work')).rejects.toBeInstanceOf(StartRefusedError);
  await expect(driver.exec('work', ['/bin/true'])).rejects.toThrow(/not running/);
  await expect(driver.get('work')).resolves.toMatchObject({ status: 'stopped' });
});

it.each([
  { operation: 'create', method: 'create' },
  { operation: 'prepare-import', method: 'import' },
  { operation: 'export', method: 'export' },
] as const)(
  'leaves lock and stage handling on the node after a failed $method',
  async ({ operation, method }) => {
    const operations: string[] = [];
    const exec: Exec = (call) => {
      expect(call.command).toBe(python);
      expect(call.args?.slice(0, 4)).toEqual(['-I', '-S', '-B', '-c']);
      expect(call.env).toEqual({ LC_ALL: 'C', PATH: '/usr/bin:/bin' });
      operations.push(call.args?.[5] ?? '');
      return Promise.resolve({ ...success, exitCode: 1, stderr: 'injected' });
    };
    const driver = createBareLinuxDriver({ exec, python, root: '/pods', startFence: () => true });
    const archive = '/backups/work.tar';
    const action = {
      create: () => driver.create('/image', 'work'),
      import: () => driver.import(archive, 'work', '/pods'),
      export: () => driver.export('work', archive),
    };
    await expect(action[method]()).rejects.toMatchObject({ providerDiagnostic: 'injected' });
    expect(operations).toEqual([operation]);
  },
);
