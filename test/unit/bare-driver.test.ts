import { describe, expect, it } from 'vitest';
import type { Exec, ExecRequest } from '../../src/exec.js';
import { createBareLinuxDriver, createBareMacosDriver } from '../../src/bare-driver.js';
import { StartRefusedError } from '../../src/pod-driver.js';
import { BareStorageError, BareUnsupportedError } from '../../src/bare/error.js';
import { parseApplyRequest } from '../../src/settings.js';

const success = { exitCode: 0, signal: null, stdout: '', stderr: '' };
const node = '/test/bin/node';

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
        const driver = create({ exec, node, root: '/tmp/pods', startFence: () => true });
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
      const driver = create({ exec, node, root: '/tmp/pods', startFence: () => true });
      await expect(driver.create('/tmp/image', '../escape')).rejects.toThrow();
      await expect(driver.pause('pod')).rejects.toBeInstanceOf(BareUnsupportedError);
      await expect(driver.resume('pod')).rejects.toBeInstanceOf(BareUnsupportedError);
      expect(calls).toEqual([]);
    });

    it('rejects relative roots before issuing any command', () => {
      const exec: Exec = () => {
        throw new Error('unexpected command');
      };
      expect(() => create({ exec, node, root: 'relative', startFence: () => true })).toThrow();
      expect(() => create({ exec, node: 'node', root: '/pods', startFence: () => true })).toThrow();
    });

    it('refuses launch at the fence before issuing any command', async () => {
      const calls: ExecRequest[] = [];
      const exec: Exec = (request) => {
        calls.push(request);
        return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
      };
      const driver = create({ exec, node, root: '/tmp/pods', startFence: () => false });
      await expect(driver.launch('/tmp/image', 'pod')).rejects.toBeInstanceOf(StartRefusedError);
      expect(calls).toEqual([]);
    });

    it('refuses import into a different root before issuing any command', async () => {
      const calls: ExecRequest[] = [];
      const exec: Exec = (request) => {
        calls.push(request);
        return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
      };
      const driver = create({ exec, node, root: '/tmp/pods', startFence: () => true });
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
        const driver = create({ exec, node, root: '/tmp/pods', startFence: () => true });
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
        const driver = create({ exec, node, root: '/tmp/pods', startFence: () => true });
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
  const driver = createBareMacosDriver({ exec, node, root: '/pods', startFence: () => true });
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
  const linux = createBareLinuxDriver({ exec, node, root: '/pods', startFence: () => true });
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
    node,
    root: '/pods',
    startFence: () => true,
    exec: (call) => {
      calls.push(call);
      return Promise.resolve({
        ...success,
        stdout: JSON.stringify('{"status":"running","metadata":{}}'),
      });
    },
  });
  await expect(driver.remove('work')).rejects.toThrow(/running/);
  expect(calls.map((call) => call.args?.[3])).toEqual(['lock', 'clean-stage', 'read', 'unlock']);
});

it('checks the start fence before any node command', async () => {
  const exec: Exec = () => {
    throw new Error('unexpected command');
  };
  const driver = createBareMacosDriver({ exec, node, root: '/pods', startFence: () => false });
  await expect(driver.start('work')).rejects.toBeInstanceOf(StartRefusedError);
  await expect(driver.pendingOperations('work')).resolves.toBe(false);
});

it('closes admission before consulting a refusing restart fence', async () => {
  let state = '{"status":"running","metadata":{}}';
  const driver = createBareLinuxDriver({
    node,
    root: '/pods',
    startFence: () => {
      expect(state).toContain('"status":"stopped"');
      return false;
    },
    exec: (call) => {
      if (['lock', 'clean-stage', 'unlock'].includes(call.args?.[3] ?? '')) {
        return Promise.resolve(success);
      }
      if (call.args?.[3] === 'read') {
        return Promise.resolve({ ...success, stdout: JSON.stringify(state) });
      }
      if (call.args?.[3] === 'write' && typeof call.stdin === 'string') {
        state = call.stdin;
        return Promise.resolve(success);
      }
      throw new Error('unexpected command');
    },
  });
  await expect(driver.restart('work')).rejects.toBeInstanceOf(StartRefusedError);
  await expect(driver.exec('work', ['/bin/true'])).rejects.toThrow(/not running/);
  await expect(driver.get('work')).resolves.toMatchObject({ status: 'stopped' });
});

it.each([
  { failure: 'copy', calls: ['plan-pod', 'stage-pod', 'copy'], method: 'create' },
  { failure: 'write', calls: ['plan-pod', 'stage-pod', 'copy', 'write'], method: 'create' },
  {
    failure: 'publish-pod',
    calls: ['plan-pod', 'stage-pod', 'copy', 'write', 'publish-pod'],
    method: 'create',
  },
  { failure: 'tar', calls: ['plan-pod', 'stage-pod', 'tar'], method: 'import' },
  {
    failure: 'tar',
    calls: ['read', 'plan-archive', 'stage-archive', 'tar'],
    method: 'export',
  },
  {
    failure: 'publish-archive',
    calls: ['read', 'plan-archive', 'stage-archive', 'tar', 'publish-archive'],
    method: 'export',
  },
] as const)(
  'cleans only the stage after $method fails at $failure',
  async ({ failure, calls, method }) => {
    const operations: string[] = [];
    const stage = method === 'export' ? '/backups/.container-pods-export-temp' : '/pods/.work-temp';
    const exec: Exec = (call) => {
      const operation = call.command === node ? call.args?.[3] : 'tar';
      if (!operation) throw new Error('unexpected command');
      operations.push(operation);
      if (operation.startsWith('stage-')) expect(call.args?.slice(6)).toEqual([stage]);
      if (operation === failure)
        return Promise.resolve({ ...success, exitCode: 1, stderr: 'injected' });
      const stdout =
        operation === 'read'
          ? JSON.stringify('{"status":"stopped","metadata":{}}')
          : JSON.stringify(stage);
      return Promise.resolve({ ...success, stdout });
    };
    const driver = createBareLinuxDriver({ exec, node, root: '/pods', startFence: () => true });
    const archive = '/backups/work.tar';
    const action = {
      create: () => driver.create('/image', 'work'),
      import: () => driver.import(archive, 'work', '/pods'),
      export: () => driver.export('work', archive),
    };
    await expect(action[method]()).rejects.toThrow('injected');
    expect(operations).toEqual(['lock', 'clean-stage', ...calls, 'clean-stage', 'unlock']);
  },
);
