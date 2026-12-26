import { describe, expect, it } from 'vitest';
import {
  createLxdDriver,
  LxdForceRemovePartialError,
  StartRefusedError,
} from '../../src/lxd-driver.js';
import type { Exec, ExecRequest } from '../../src/exec.js';
import { FakeLxd } from '../support/fake-lxd.js';
import { PodReplacedError } from '../../src/pod-driver.js';
import { LxdInstanceNotFoundError } from '../../src/lxd-driver.js';
import { lxdHttpFixture } from '../support/lxd-http-fixture.js';

// Route HTTP mutations through the fixture while retaining the selected CLI identity.
function routedFixture(exec: Exec, project: string, remote: string, calls: ExecRequest[]): Exec {
  const routed = lxdHttpFixture(exec, project);
  return (request) => {
    calls.push(request);
    if (request.command === 'env' && request.args?.at(-1) === `${remote}:/1.0?project=${project}`)
      return routed({
        ...request,
        args: [...request.args.slice(0, -1), `/1.0?project=${project}`],
      });
    return routed(request);
  };
}

describe('LXD lifecycle boundaries', () => {
  it('refuses mixed metadata keys before invoking LXD', async () => {
    const calls: ExecRequest[] = [];
    const driver = createLxdDriver({
      project: 'chosen',
      connection: { remote: 'node', endpoint: { kind: 'unix', socketPath: '/run/lxd/socket' } },
      canStart: () => true,
      exec: (request) => {
        calls.push(request);
        return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
      },
    });
    await expect(
      driver.setMetadata('ctr-1', { 'user.label': 'value', 'limits.cpu': '2' } as Record<
        string,
        string
      >),
    ).rejects.toMatchObject({
      outcome: 'not-applied',
      cause: { message: 'Invalid LXD metadata key' },
    });
    expect(calls).toEqual([]);
  });
  it('treats a dash-prefixed explicit remote as an operand for operation listing', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '[]', stderr: '' });
    };
    const driver = createLxdDriver({
      project: 'chosen',
      exec,
      canStart: () => true,
      connection: { remote: '-node', endpoint: { kind: 'unix', socketPath: '/run/lxd/socket' } },
    });
    await driver.pendingOperations('ctr-1');
    await driver.addTunDevice('ctr-1');
    await driver.addDiskDevice('ctr-1', 'data', { source: '/source', target: '/target' });
    expect(calls[0]?.args).toEqual([
      'LXC_ALIASES=1',
      'lxc',
      '--project',
      'chosen',
      'operation',
      'list',
      '--format=json',
      '--',
      '-node:',
    ]);
    expect(calls[2]?.args).toEqual([
      'LXC_ALIASES=1',
      'lxc',
      '--project',
      'chosen',
      'config',
      'device',
      'add',
      '--',
      '-node:ctr-1',
      'data',
      'disk',
      'source=/source',
      'path=/target',
      'readonly=false',
    ]);
  });
  it('scopes inventory and configuration reads to the explicit remote', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: request.args?.includes('list') ? '[]' : '{"expanded_config":{}}',
        stderr: '',
      });
    };
    const driver = createLxdDriver({
      project: 'chosen',
      exec,
      canStart: () => true,
      connection: { remote: 'node', endpoint: { kind: 'unix', socketPath: '/run/lxd/socket' } },
    });
    expect(await driver.list()).toEqual([]);
    expect(await driver.getConfiguredEnvironment('ctr-1')).toEqual({});
    expect(await driver.samples('ctr-1')).toEqual({});
    expect(calls.map((call) => call.args)).toEqual([
      ['LXC_ALIASES=1', 'lxc', '--project', 'chosen', 'list', '--format', 'json', '--', 'node:'],
      ['LXC_ALIASES=1', 'lxc', 'query', '--', 'node:/1.0/instances/ctr-1?project=chosen'],
      ['LXC_ALIASES=1', 'lxc', 'query', '--', 'node:/1.0/instances/ctr-1/state?project=chosen'],
    ]);
  });
  it('observes and resumes on the explicit remote', async () => {
    const calls: ExecRequest[] = [];
    const fake: Exec = () => {
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: '{"status":"Frozen"}',
        stderr: '',
      });
    };
    const routed = lxdHttpFixture(fake, 'chosen');
    const exec: Exec = (request) => {
      calls.push(request);
      if (request.command === 'env' && request.args?.at(-1) === 'node:/1.0?project=chosen')
        return routed({ ...request, args: [...request.args.slice(0, -1), '/1.0?project=chosen'] });
      return routed(request);
    };
    const driver = createLxdDriver({
      project: 'chosen',
      exec,
      canStart: () => true,
      connection: { remote: 'node', endpoint: { kind: 'unix', socketPath: '/run/lxd/socket' } },
    });
    await driver.resume('ctr-1');
    expect(calls[0]?.args).toContain('node:/1.0/instances/ctr-1/state?project=chosen');
    const writes = calls.filter(
      (request) => request.command === 'curl' && request.args?.includes('PUT'),
    );
    expect(writes).toHaveLength(1);
    expect(writes[0]?.args).toContain('/run/lxd/socket');
    expect(writes[0]?.args?.at(-1)).toBe('http://lxd/1.0/instances/ctr-1/state?project=chosen');
    expect(writes[0]?.stdin).toBe('{"action":"unfreeze"}');
  });
  it('scopes operation observation and environment writes to the selected remote', async () => {
    const calls: ExecRequest[] = [];
    const exec = routedFixture(
      () => Promise.resolve({ exitCode: 0, signal: null, stdout: '[]', stderr: '' }),
      'chosen',
      'node',
      calls,
    );
    const driver = createLxdDriver({
      project: 'chosen',
      exec: (request) => {
        if (
          request.command !== 'curl' ||
          request.args?.includes('--request') ||
          request.args?.at(-1) !== 'http://lxd/1.0/instances/ctr-1?project=chosen'
        )
          return exec(request);
        expect(request.args).toContain('/run/lxd/socket');
        return Promise.resolve({
          exitCode: 0,
          signal: null,
          stdout: 'HTTP/1.1 200 OK\r\nETag: "v1"\r\n\r\n{"metadata":{"description":"kept"}}',
          stderr: '',
        });
      },
      canStart: () => true,
      connection: { remote: 'node', endpoint: { kind: 'unix', socketPath: '/run/lxd/socket' } },
    });
    await driver.pendingOperations('ctr-1');
    await driver.setEnvironment('ctr-1', { TEST: 'value' });
    await driver.forceStop('ctr-1');
    await driver.stop('ctr-1', { timeoutSeconds: 5 });
    expect(calls[0]?.args).toContain('node:');
    const writes = calls.filter(
      (call) => call.command === 'curl' && call.args?.includes('--request'),
    );
    expect(writes.map((call) => [call.args?.at(-1), call.stdin])).toEqual([
      [
        'http://lxd/1.0/instances/ctr-1?project=chosen',
        '{"config":{"environment.TEST":"value"},"description":"kept"}',
      ],
      ['http://lxd/1.0/instances/ctr-1/state?project=chosen', '{"action":"stop","force":true}'],
      [
        'http://lxd/1.0/instances/ctr-1/state?project=chosen',
        '{"action":"stop","timeout":5,"force":false}',
      ],
    ]);
    for (const write of writes) expect(write.args).toContain('/run/lxd/socket');
  });
  it('scopes device and metadata commands to the selected remote', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    };
    const driver = createLxdDriver({
      project: 'chosen',
      exec,
      canStart: () => true,
      connection: { remote: 'node', endpoint: { kind: 'unix', socketPath: '/run/lxd/socket' } },
    });
    await driver.getPinnedIPv4('ctr-1', 'eth0');
    await driver.addTunDevice('ctr-1');
    await driver.addDiskDevice('ctr-1', 'data', { source: '/source', target: '/target' });
    await driver.addProxyDevice('ctr-1', 'proxy', 8080);
    await driver.listDevices('ctr-1');
    await driver.setMetadata('ctr-1', { 'user.test': 'value' });
    expect(calls.map((call) => call.args)).toEqual([
      [
        'LXC_ALIASES=1',
        'lxc',
        '--project',
        'chosen',
        'config',
        'device',
        'get',
        '--',
        'node:ctr-1',
        'eth0',
        'ipv4.address',
      ],
      [
        'LXC_ALIASES=1',
        'lxc',
        '--project',
        'chosen',
        'config',
        'device',
        'add',
        '--',
        'node:ctr-1',
        'tun',
        'unix-char',
        'source=/dev/net/tun',
        'path=/dev/net/tun',
      ],
      [
        'LXC_ALIASES=1',
        'lxc',
        '--project',
        'chosen',
        'config',
        'device',
        'add',
        '--',
        'node:ctr-1',
        'data',
        'disk',
        'source=/source',
        'path=/target',
        'readonly=false',
      ],
      [
        'LXC_ALIASES=1',
        'lxc',
        '--project',
        'chosen',
        'config',
        'device',
        'add',
        '--',
        'node:ctr-1',
        'proxy',
        'proxy',
        'listen=tcp:127.0.0.1:8080',
        'connect=tcp:127.0.0.1:8080',
      ],
      [
        'LXC_ALIASES=1',
        'lxc',
        '--project',
        'chosen',
        'config',
        'device',
        'list',
        '--',
        'node:ctr-1',
      ],
      [
        'LXC_ALIASES=1',
        'lxc',
        '--project',
        'chosen',
        'config',
        'set',
        '--',
        'node:ctr-1',
        'user.test=value',
      ],
    ]);
  });
  it('passes explicit remote operands for creation and direct lifecycle commands', async () => {
    const calls: ExecRequest[] = [];
    const exec = routedFixture(
      () => Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' }),
      'chosen',
      'node',
      calls,
    );
    const driver = createLxdDriver({
      project: 'chosen',
      exec,
      canStart: () => true,
      connection: { remote: 'node', endpoint: { kind: 'unix', socketPath: '/run/lxd/socket' } },
    });
    await driver.create('images:alpine', 'ctr-1');
    await driver.launch('images:alpine', 'ctr-1');
    await driver.restart('ctr-1');
    await driver.pause('ctr-1');
    await driver.exec('ctr-1', ['true']);
    await driver.execTerminal('ctr-1', ['true']);
    expect(
      calls.filter((call) => call.args?.includes('--project')).map((call) => call.args),
    ).toEqual([
      ['LXC_ALIASES=1', 'lxc', '--project', 'chosen', 'init', '--', 'images:alpine', 'node:ctr-1'],
      [
        'LXC_ALIASES=1',
        'lxc',
        '--project',
        'chosen',
        'launch',
        '--',
        'images:alpine',
        'node:ctr-1',
      ],
      [
        'LXC_ALIASES=1',
        'lxc',
        '--project',
        'chosen',
        'exec',
        '--force-noninteractive',
        '--',
        'node:ctr-1',
        'true',
      ],
      [
        'LXC_ALIASES=1',
        'lxc',
        '--project',
        'chosen',
        'exec',
        '--force-interactive',
        '--',
        'node:ctr-1',
        'true',
      ],
    ]);
    const writes = calls.filter(
      (call) => call.command === 'curl' && call.args?.includes('--request'),
    );
    expect(writes.map((call) => call.stdin)).toEqual([
      '{"action":"restart"}',
      '{"action":"freeze"}',
    ]);
    for (const write of writes) {
      expect(write.args).toContain('/run/lxd/socket');
      expect(write.args?.at(-1)).toBe('http://lxd/1.0/instances/ctr-1/state?project=chosen');
    }
  });
  it('uses the selected remote for an unqualified image alias', async () => {
    const calls: ExecRequest[] = [];
    const fingerprint = 'a'.repeat(64);
    const identity = {
      api_extensions: ['instance_create_start'],
      environment: { certificate_fingerprint: 'cert', server_name: 'node', server_pid: 1 },
      auth: 'trusted',
      auth_user_name: 'user',
    };
    const exec: Exec = (request) => {
      calls.push(request);
      if (request.args?.at(-1) === 'node:/1.0?project=chosen')
        return Promise.resolve({
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify(identity),
          stderr: '',
        });
      if (request.args?.at(-1) === 'http://lxd/1.0?project=chosen')
        return Promise.resolve({
          exitCode: 0,
          signal: null,
          stdout: `HTTP/1.1 200 OK\r\n\r\n${JSON.stringify({ metadata: identity })}`,
          stderr: '',
        });
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: request.args?.at(-1)?.includes('/images/aliases/')
          ? `HTTP/1.1 200 OK\r\n\r\n${JSON.stringify({ metadata: { target: fingerprint } })}`
          : 'HTTP/1.1 200 OK\r\n\r\n{"type":"sync"}',
        stderr: '',
      });
    };
    const driver = createLxdDriver({
      project: 'chosen',
      exec,
      canStart: () => true,
      connection: { remote: 'node', endpoint: { kind: 'unix', socketPath: '/run/lxd/socket' } },
    });
    await driver.launch('base', 'ctr-1');
    expect(calls[3]?.args).toContain('--unix-socket');
    expect(calls[3]?.args).toContain('/run/lxd/socket');
    expect(calls[3]?.args?.at(-1)).toBe('http://lxd/1.0/instances?project=chosen');
  });
  it('keeps the exec instance after a flag value equal to the separator', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    };
    const driver = createLxdDriver({
      project: 'chosen',
      exec,
      canStart: () => true,
      connection: { remote: 'node', endpoint: { kind: 'unix', socketPath: '/run/lxd/socket' } },
    });
    await driver.exec('ctr-1', ['true'], { cwd: '--' });
    await driver.execTerminal('ctr-1', ['true'], { cwd: '--' });
    for (const call of calls) {
      const args = call.args ?? [];
      // The CLI consumes a separate string flag value before interpreting --.
      let index = args.indexOf('exec') + 1;
      while (index < args.length && args[index] !== '--') {
        if (args[index] === '--cwd' || args[index] === '--env') index++;
        index++;
      }
      expect(args[index]).toBe('--');
      expect(args.slice(index + 1)).toEqual(['node:ctr-1', 'true']);
    }
  });
  it('keeps the constructed remote when options change during a force removal', async () => {
    const calls: ExecRequest[] = [];
    const connection = {
      remote: 'first',
      endpoint: { kind: 'unix' as const, socketPath: '/run/lxd/socket' },
    };
    const fake: Exec = async () => {
      if (calls.length === 1) {
        await Promise.resolve();
        connection.remote = 'second';
      }
      return {
        exitCode: 0,
        signal: null,
        stdout: '{"status":"Running","ephemeral":false}',
        stderr: '',
      };
    };
    const exec = routedFixture(fake, 'default', 'first', calls);
    const driver = createLxdDriver({ project: 'default', connection, exec, canStart: () => true });
    await driver.forceRemove('ctr-1');
    expect(calls[0]?.args?.at(-1)).toBe('first:/1.0/instances/ctr-1?project=default');
    const writes = calls.filter(
      (call) => call.command === 'curl' && call.args?.includes('--request'),
    );
    expect(writes.map((call) => call.args?.at(-1))).toEqual([
      'http://lxd/1.0/instances/ctr-1/state?project=default',
      'http://lxd/1.0/instances/ctr-1?project=default',
    ]);
    expect(
      calls
        .filter((call) => call.command === 'env' && call.args?.includes('query'))
        .every((call) => !call.args?.at(-1)?.startsWith('second:')),
    ).toBe(true);
  });
  it('pins explicit connections without transport discovery', async () => {
    const calls: ExecRequest[] = [];
    const fake: Exec = (request) => {
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: request.args?.includes('list')
          ? JSON.stringify([{ name: 'ctr-1', type: 'container', status: 'Stopped', config: {} }])
          : '',
        stderr: '',
      });
    };
    const exec = routedFixture(fake, 'chosen', 'node', calls);
    const driver = createLxdDriver({
      project: 'chosen',
      connection: { remote: 'node', endpoint: { kind: 'unix', socketPath: '/run/lxd/socket' } },
      exec,
      canStart: () => true,
    });
    await driver.start('ctr-1');
    await driver.remove('ctr-1');
    expect(calls[0]?.args).toContain('node:');
    const writes = calls.filter(
      (call) => call.command === 'curl' && call.args?.includes('--request'),
    );
    expect(writes.map((call) => call.args?.at(-1))).toEqual([
      'http://lxd/1.0/instances/ctr-1/state?project=chosen',
      'http://lxd/1.0/instances/ctr-1?project=chosen',
    ]);
    expect(calls.some((call) => call.args?.includes('remote'))).toBe(false);
  });
  it.each(['123', 'trailing-'])(
    'manages an existing name %s while refusing creation',
    async (name) => {
      const calls: ExecRequest[] = [];
      const fake: Exec = (request) => {
        return Promise.resolve({
          exitCode: 0,
          signal: null,
          stdout: request.args?.some((arg) => arg.includes('/storage-pools/'))
            ? '{"config":{}}'
            : JSON.stringify([
                {
                  name,
                  type: 'container',
                  status: 'Stopped',
                  config: {},
                  expanded_devices: { root: { type: 'disk', path: '/', pool: 'p' } },
                },
              ]),
          stderr: '',
        });
      };
      const routed = lxdHttpFixture(fake, 'default');
      const exec: Exec = (request) => {
        calls.push(request);
        return routed(request);
      };
      const driver = createLxdDriver({ project: 'default', exec, canStart: () => true });
      expect((await driver.get(name))?.name).toBe(name);
      await driver.start(name);
      await driver.stop(name, { timeoutSeconds: 1 });
      await driver.exec(name, ['true']);
      await driver.remove(name);
      await expect(driver.create('image', name)).rejects.toThrow();
      expect(
        calls.filter((call) => call.command === 'curl' && call.args?.includes('--request')),
      ).toHaveLength(3);
      expect(calls.some((call) => call.args?.includes('init'))).toBe(false);
    },
  );
  it('preserves transport exceptions and allows the noninteractive default to be disabled', async () => {
    const cause = new Error('transport');
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.reject(cause);
    };
    const driver = createLxdDriver({ project: 'default', exec, canStart: () => true });
    await expect(driver.exec('ctr-1', ['true'], { forceNoninteractive: false })).rejects.toBe(
      cause,
    );
    expect(calls[0]?.args).not.toContain('--force-noninteractive');
  });
  it('reports a successful stop when deletion fails', async () => {
    const cause = new Error('transport failed');
    const calls: ExecRequest[] = [];
    const fake: Exec = (request) => {
      if (request.args?.includes('DELETE')) return Promise.reject(cause);
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: '{"status":"Running","ephemeral":false}',
        stderr: '',
      });
    };
    const routed = lxdHttpFixture(fake, 'default');
    const exec: Exec = (request) => {
      calls.push(request);
      return routed(request);
    };
    const driver = createLxdDriver({ project: 'default', exec, canStart: () => true });
    const error: unknown = await driver.forceRemove('ctr-1').catch((value: unknown) => value);
    expect(error).toBeInstanceOf(LxdForceRemovePartialError);
    expect(error).toMatchObject({ instanceName: 'ctr-1', cause });
    expect(
      calls
        .filter((call) => call.command === 'curl' && call.args?.includes('--request'))
        .map((call) => call.args?.[call.args.indexOf('--request') + 1]),
    ).toEqual(['PUT', 'DELETE']);
  });
  it.each(['legacy', 'identity'] as const)('preserves the receiver of a %s fence', async (kind) => {
    const host = new FakeLxd('default');
    const setup = createLxdDriver({ project: 'default', exec: host.exec, canStart: () => true });
    await setup.create('image', 'ctr-1');
    const options = {
      project: 'default',
      exec: host.exec,
      blocked: true,
      canStart(this: { blocked: boolean }): boolean {
        return !this.blocked;
      },
      ...(kind === 'identity'
        ? {
            canStartIdentity(this: { blocked: boolean }): boolean {
              return !this.blocked;
            },
          }
        : {}),
    };
    const before = host.writes;
    await expect(createLxdDriver(options).start('ctr-1')).rejects.toBeInstanceOf(StartRefusedError);
    expect(host.writes).toBe(before);
  });
  it.each([
    ['start', 'remove'],
    ['start', 'swap'],
    ['restart', 'remove'],
    ['restart', 'swap'],
    ['resume', 'remove'],
    ['resume', 'swap'],
  ] as const)(
    'retains the selected identity fence when driver options %s %s',
    async (operation, mutation) => {
      const host = new FakeLxd('default');
      const setup = createLxdDriver({ project: 'default', exec: host.exec, canStart: () => true });
      await setup.launch('image', 'ctr-1');
      const id = (await setup.get('ctr-1'))?.instanceId;
      if (!id) throw new Error('Missing identity');
      let release!: () => void;
      let reached!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const entered = new Promise<void>((resolve) => {
        reached = resolve;
      });
      let denied = 0;
      const options: {
        project: string;
        canStart: () => boolean;
        canStartIdentity?: () => boolean;
        exec: Exec;
      } = {
        project: 'default',
        canStart: () => false,
        exec: async (request: ExecRequest) => {
          if (request.args?.includes('list')) {
            reached();
            await gate;
          }
          return host.exec(request);
        },
      };
      options.canStartIdentity = () => {
        denied++;
        return false;
      };
      const driver = createLxdDriver(options);
      const before = host.writes;
      const pending = expect(
        driver[operation]('ctr-1', { expectedInstanceId: id }),
      ).rejects.toBeInstanceOf(StartRefusedError);
      await entered;
      if (mutation === 'remove') delete options.canStartIdentity;
      else options.canStartIdentity = () => true;
      release();
      await pending;
      expect(denied).toBe(1);
      expect(host.writes).toBe(before);
    },
  );
  it('reports replacement before judging the observed resume state', async () => {
    const host = new FakeLxd('default');
    const setup = createLxdDriver({ project: 'default', exec: host.exec, canStart: () => true });
    await setup.launch('image', 'ctr-1');
    await setup.pause('ctr-1');
    const id = (await setup.get('ctr-1'))?.instanceId;
    if (!id) throw new Error('Missing identity');
    const driver = createLxdDriver({
      project: 'default',
      canStart: () => true,
      exec: async (request) => {
        if (
          request.args?.[2] === 'query' &&
          request.args.at(-1)?.includes('/state?') &&
          !request.args.includes('PUT')
        ) {
          await setup.forceRemove('ctr-1');
          await setup.create('image', 'ctr-1');
        }
        return host.exec(request);
      },
    });
    await expect(driver.resume('ctr-1', { expectedInstanceId: id })).rejects.toBeInstanceOf(
      PodReplacedError,
    );
  });
  it.each([
    { status: 'Stopped', stateful: false, action: 'start', restore: false },
    { status: 'Stopped', stateful: true, action: 'start', restore: true },
    { status: 'Frozen', stateful: false, action: 'unfreeze', restore: false },
  ])(
    'starts from the checked observation for $status and stateful=$stateful',
    async ({ status, stateful, action, restore }) => {
      const calls: ExecRequest[] = [];
      const driver = createLxdDriver({
        project: 'default',
        canStart: () => true,
        exec: lxdHttpFixture((request) => {
          calls.push(request);
          if (request.args?.[2] === 'remote')
            return Promise.resolve({ exitCode: 0, signal: null, stderr: '', stdout: 'local\n' });
          if (request.args?.includes('list'))
            return Promise.resolve({
              exitCode: 0,
              signal: null,
              stderr: '',
              stdout: JSON.stringify([
                {
                  name: 'ctr-1',
                  type: 'container',
                  status,
                  stateful,
                  config: {},
                  expanded_devices: { root: { type: 'disk', path: '/', pool: 'p' } },
                },
              ]),
            });
          if (!request.args?.includes('--request'))
            return Promise.resolve({
              exitCode: 0,
              signal: null,
              stderr: '',
              stdout: '{"config":{"volatile.uuid":"id"}}',
            });
          return Promise.resolve({
            exitCode: 0,
            signal: null,
            stderr: '',
            stdout: '{"type":"sync"}',
          });
        }, 'default'),
      });
      await driver.start('ctr-1', { expectedInstanceId: 'id' });
      expect(calls.at(-1)?.args).toEqual([
        'LXC_ALIASES=1',
        'lxc',
        'query',
        '--request',
        'PUT',
        '--data',
        JSON.stringify({ action, stateful: restore }),
        '--raw',
        '--',
        '/1.0/instances/ctr-1/state?project=default',
      ]);
    },
  );
  it.each([
    ['start', false],
    ['start', true],
    ['restart', false],
    ['restart', true],
    ['resume', false],
    ['resume', true],
  ] as const)(
    'refuses replacement while the identity fence awaits %s (explicit %s)',
    async (operation, explicit) => {
      const host = new FakeLxd('default');
      const setup = createLxdDriver({ project: 'default', exec: host.exec, canStart: () => true });
      await setup.launch('image', 'ctr-1');
      if (operation === 'resume') await setup.pause('ctr-1');
      const original = (await setup.get('ctr-1'))?.instanceId;
      if (!original) throw new Error('Missing identity');
      let release!: () => void;
      let reached!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const entered = new Promise<void>((resolve) => {
        reached = resolve;
      });
      const driver = createLxdDriver({
        project: 'default',
        exec: host.exec,
        canStart: () => true,
        canStartIdentity: async () => {
          reached();
          await gate;
          return true;
        },
      });
      const selected = { expectedInstanceId: original };
      const result = expect(
        driver[operation]('ctr-1', explicit ? selected : undefined),
      ).rejects.toMatchObject({ name: 'PodReplacedError', expectedInstanceId: original });
      await entered;
      await setup.forceRemove('ctr-1');
      await setup.create('image', 'ctr-1');
      selected.expectedInstanceId = (await setup.get('ctr-1'))?.instanceId ?? '';
      release();
      await result;
    },
  );
  it.each(['start', 'restart', 'resume'] as const)(
    'refuses %s without calling an offline executor for a legacy fence',
    async (operation) => {
      const driver = createLxdDriver({
        project: 'default',
        canStart: () => false,
        exec: () => {
          throw new Error('offline');
        },
      });
      await expect(driver[operation]('ctr-1')).rejects.toBeInstanceOf(StartRefusedError);
    },
  );
  it('captures stop timeout and identity before waiting for observation', async () => {
    const host = new FakeLxd('default');
    const setup = createLxdDriver({ project: 'default', exec: host.exec, canStart: () => true });
    await setup.launch('image', 'ctr-1');
    const id = (await setup.get('ctr-1'))?.instanceId;
    if (!id) throw new Error('Missing identity');
    let release!: () => void;
    let reached!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const requests: ExecRequest[] = [];
    const driver = createLxdDriver({
      project: 'default',
      canStart: () => true,
      exec: async (request) => {
        requests.push(request);
        if (request.args?.includes('list')) {
          reached();
          await gate;
        }
        return host.exec(request);
      },
    });
    const options = { timeoutSeconds: 12, expectedInstanceId: id };
    const stopping = driver.stop('ctr-1', options);
    await entered;
    options.timeoutSeconds = 99;
    options.expectedInstanceId = 'other';
    release();
    await stopping;
    expect(requests.some((r) => r.stdin === '{"action":"stop","timeout":12,"force":false}')).toBe(
      true,
    );
  });
  it.each(['start', 'restart', 'resume'] as const)(
    'rejects an invalid name before the %s identity observation',
    async (operation) => {
      const calls: ExecRequest[] = [];
      const driver = createLxdDriver({
        project: 'default',
        canStart: () => true,
        exec: (request) => {
          calls.push(request);
          return Promise.resolve({ exitCode: 0, signal: null, stdout: '[]', stderr: '' });
        },
      });
      await expect(driver[operation]('../bad')).rejects.toThrow();
      expect(calls).toEqual([]);
    },
  );
  it.each(['restart', 'resume'] as const)(
    'presents the observed identity when calling %s without an expectation',
    async (operation) => {
      const host = new FakeLxd('default');
      const seen: unknown[] = [];
      const driver = createLxdDriver({
        project: 'default',
        exec: host.exec,
        canStart: () => true,
        canStartIdentity: (pod) => {
          seen.push(pod);
          return true;
        },
      });
      await driver.launch('image', 'ctr-1');
      const id = (await driver.get('ctr-1'))?.instanceId;
      if (operation === 'resume') await driver.pause('ctr-1');
      seen.length = 0;
      await driver[operation]('ctr-1');
      expect(seen).toEqual([{ name: 'ctr-1', instanceId: id }]);
    },
  );
  it('presents the observed identity when starting without an expectation', async () => {
    const host = new FakeLxd('default');
    const seen: unknown[] = [];
    const driver = createLxdDriver({
      project: 'default',
      exec: host.exec,
      canStart: () => true,
      canStartIdentity: (pod) => {
        seen.push(pod);
        return true;
      },
    });
    await driver.create('image', 'ctr-1');
    const id = (await driver.get('ctr-1'))?.instanceId;
    await driver.start('ctr-1');
    expect(seen).toEqual([{ name: 'ctr-1', instanceId: id }]);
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
  ] as const)('allows %s with a matching identity', async (operation) => {
    const host = new FakeLxd('default');
    const driver = createLxdDriver({ project: 'default', exec: host.exec, canStart: () => true });
    await driver.create('image', 'ctr-1');
    const id = (await driver.get('ctr-1'))?.instanceId;
    if (!id) throw new Error('Missing identity');
    if (['stop', 'forceStop', 'restart', 'pause', 'resume'].includes(operation))
      await driver.start('ctr-1');
    if (operation === 'resume') await driver.pause('ctr-1');
    const options = { expectedInstanceId: id };
    const action =
      operation === 'stop'
        ? driver.stop('ctr-1', { timeoutSeconds: 1, ...options })
        : driver[operation]('ctr-1', options);
    await expect(action).resolves.toBeUndefined();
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
  ] as const)('refuses an identity expectation when %s observes no identity', async (operation) => {
    const host = new FakeLxd('default');
    const driver = createLxdDriver({ project: 'default', exec: host.exec, canStart: () => true });
    await driver.create('image', 'ctr-1');
    host.omitIdentity('ctr-1');
    const before = host.writes;
    const options = { expectedInstanceId: 'old' };
    const action =
      operation === 'stop'
        ? driver.stop('ctr-1', { timeoutSeconds: 1, ...options })
        : driver[operation]('ctr-1', options);
    await expect(action).rejects.toMatchObject({
      expectedInstanceId: 'old',
      actualInstanceId: undefined,
    });
    expect(host.writes).toBe(before);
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
  ] as const)('reports absence for %s with an identity expectation', async (operation) => {
    const host = new FakeLxd('default');
    const driver = createLxdDriver({ project: 'default', exec: host.exec, canStart: () => true });
    const options = { expectedInstanceId: 'old' };
    const action =
      operation === 'stop'
        ? driver.stop('ctr-1', { timeoutSeconds: 1, ...options })
        : driver[operation]('ctr-1', options);
    await expect(action).rejects.toBeInstanceOf(LxdInstanceNotFoundError);
    expect(host.writes).toBe(0);
  });
  it('supplies the selected identity to the start fence', async () => {
    const host = new FakeLxd('default');
    const observed: unknown[] = [];
    const driver = createLxdDriver({
      project: 'default',
      exec: host.exec,
      canStart: () => true,
      canStartIdentity: (pod) => {
        observed.push(pod);
        return true;
      },
    });
    await driver.create('image', 'ctr-1');
    const id = (await driver.get('ctr-1'))?.instanceId;
    if (!id) throw new Error('Missing identity');
    await driver.start('ctr-1', { expectedInstanceId: id });
    expect(observed).toEqual([{ name: 'ctr-1', instanceId: id }]);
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
  ] as const)('refuses a stale identity for %s', async (operation) => {
    const host = new FakeLxd('default');
    const driver = createLxdDriver({ project: 'default', exec: host.exec, canStart: () => true });
    await driver.create('image', 'ctr-1');
    const old = (await driver.get('ctr-1'))?.instanceId;
    if (!old) throw new Error('Missing fixture identity');
    await driver.remove('ctr-1');
    await driver.create('image', 'ctr-1');
    const actual = (await driver.get('ctr-1'))?.instanceId;
    const options = { expectedInstanceId: old };
    const action =
      operation === 'stop'
        ? driver.stop('ctr-1', { timeoutSeconds: 1, ...options })
        : driver[operation]('ctr-1', options);
    await expect(action).rejects.toBeInstanceOf(PodReplacedError);
    expect((await driver.get('ctr-1'))?.instanceId).toBe(actual);
  });
  it('refuses a fenced start before changing state', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '[]', stderr: '' });
    };
    const driver = createLxdDriver({ project: 'default', exec, canStart: () => false });
    await expect(driver.start('ctr-1')).rejects.toBeInstanceOf(StartRefusedError);
    expect(calls).toHaveLength(0);
  });

  it('passes a graceful stop timeout without forcing', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '{"type":"sync"}', stderr: '' });
    };
    const driver = createLxdDriver({
      project: 'default',
      exec: lxdHttpFixture(exec, 'default'),
      canStart: () => true,
    });
    await driver.stop('ctr-1', { timeoutSeconds: 12 });
    expect(calls[0]?.args).toEqual([
      'LXC_ALIASES=1',
      'lxc',
      'query',
      '--request',
      'PUT',
      '--data',
      '{"action":"stop","timeout":12,"force":false}',
      '--raw',
      '--',
      '/1.0/instances/ctr-1/state?project=default',
    ]);
    await expect(driver.stop('ctr-1', { timeoutSeconds: 0 })).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });

  it.each([-1, 0, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid stop timeout %s before executing',
    async (timeoutSeconds) => {
      let calls = 0;
      const exec: Exec = () => {
        calls += 1;
        return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
      };
      const driver = createLxdDriver({ project: 'default', exec, canStart: () => true });
      await expect(driver.stop('ctr-1', { timeoutSeconds })).rejects.toThrow();
      expect(calls).toBe(0);
    },
  );

  it('fences launch and restart before changing state', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '[]', stderr: '' });
    };
    const driver = createLxdDriver({ project: 'default', exec, canStart: () => false });
    await expect(driver.launch('image', 'ctr-1')).rejects.toBeInstanceOf(StartRefusedError);
    await expect(driver.restart('ctr-1')).rejects.toBeInstanceOf(StartRefusedError);
    expect(calls).toHaveLength(0);
  });

  it('uses explicit force only for the force operations', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: request.args?.includes('--request')
          ? '{"type":"sync"}'
          : '{"status":"Running","ephemeral":false}',
        stderr: '',
      });
    };
    const driver = createLxdDriver({
      project: 'default',
      exec: lxdHttpFixture(exec, 'default'),
      canStart: () => true,
    });
    await driver.remove('ctr-1');
    await driver.forceRemove('ctr-1');
    await driver.forceStop('ctr-1');
    expect(calls[0]?.args).toContain('DELETE');
    expect(calls[2]?.args).toContain('{"action":"stop","force":true}');
    expect(calls[3]?.args).toContain('DELETE');
    expect(calls[4]?.args).toContain('{"action":"stop","force":true}');
  });

  it('does not unfreeze when resume is fenced', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '[]', stderr: '' });
    };
    const driver = createLxdDriver({ project: 'default', exec, canStart: () => false });
    await expect(driver.resume('ctr-1')).rejects.toBeInstanceOf(StartRefusedError);
    expect(calls).toHaveLength(0);
  });

  it('refuses to unfreeze an instance that is stopped', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: request.args?.includes('list') ? '[]' : JSON.stringify({ status: 'Stopped' }),
        stderr: '',
      });
    };
    const driver = createLxdDriver({ project: 'default', exec, canStart: () => true });
    await expect(driver.resume('ctr-1')).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });

  it('unfreezes a frozen instance through its state endpoint', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: request.args?.includes('list')
          ? '[]'
          : request.args?.includes('--request')
            ? '{"type":"sync"}'
            : JSON.stringify({ status: 'Frozen' }),
        stderr: '',
      });
    };
    const driver = createLxdDriver({
      project: 'default',
      exec: lxdHttpFixture(exec, 'default'),
      canStart: () => true,
    });
    await driver.resume('ctr-1');
    expect(calls[1]?.args).toEqual([
      'LXC_ALIASES=1',
      'lxc',
      'query',
      '--request',
      'PUT',
      '--data',
      '{"action":"unfreeze"}',
      '--raw',
      '--',
      '/1.0/instances/ctr-1/state?project=default',
    ]);
  });

  it('returns guest exit status and forwards environment and input', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 7, signal: null, stdout: 'output', stderr: '' });
    };
    const driver = createLxdDriver({ project: 'default', exec, canStart: () => true });
    const result = await driver.exec('ctr-1', ['cat'], {
      env: { LABEL: 'a b=c' },
      stdin: 'hello\n',
    });
    expect(result.exitCode).toBe(7);
    expect(calls[0]).toEqual({
      command: 'env',
      args: [
        'LXC_ALIASES=1',
        'lxc',
        '--project',
        'default',
        'exec',
        '--force-noninteractive',
        '--env',
        'LABEL=a b=c',
        '--',
        'ctr-1',
        'cat',
      ],
      stdin: 'hello\n',
    });
  });

  it('passes metadata values as individual arguments without splitting them', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    };
    const driver = createLxdDriver({ project: 'default', exec, canStart: () => true });
    await driver.setMetadata('ctr-1', { 'user.example.label': 'a b=c\nline' });
    expect(calls[0]?.args).toEqual([
      'LXC_ALIASES=1',
      'lxc',
      '--project',
      'default',
      'config',
      'set',
      '--',
      'ctr-1',
      'user.example.label=a b=c\nline',
    ]);
  });

  it('rejects metadata keys that could be parsed as flags', async () => {
    let calls = 0;
    const exec: Exec = () => {
      calls += 1;
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    };
    const driver = createLxdDriver({ project: 'default', exec, canStart: () => true });
    await expect(
      driver.setMetadata('ctr-1', { '--help': 'x' } as Record<string, string>),
    ).rejects.toThrow();
    expect(calls).toBe(0);
  });

  it('uses LXD device commands and returns device names', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: request.args?.includes('query')
          ? JSON.stringify({ devices: {}, expanded_devices: { lan0: { type: 'nic' } } })
          : 'eth0\ntun\n',
        stderr: '',
      });
    };
    const driver = createLxdDriver({ project: 'default', exec, canStart: () => true });
    await driver.addTunDevice('ctr-1');
    expect(await driver.listDevices('ctr-1')).toEqual(['eth0', 'tun']);
    expect(calls.map((call) => call.args?.slice(4))).toEqual([
      [
        'config',
        'device',
        'add',
        '--',
        'ctr-1',
        'tun',
        'unix-char',
        'source=/dev/net/tun',
        'path=/dev/net/tun',
      ],
      ['config', 'device', 'list', '--', 'ctr-1'],
    ]);
  });

  it('reads the configured IPv4 address for the chosen NIC', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '203.0.113.5\n', stderr: '' });
    };
    const driver = createLxdDriver({ project: 'default', exec, canStart: () => true });
    expect(await driver.getPinnedIPv4('ctr-1', 'lan0')).toBe('203.0.113.5');
    expect(calls[0]?.args?.slice(4)).toEqual([
      'config',
      'device',
      'get',
      '--',
      'ctr-1',
      'lan0',
      'ipv4.address',
    ]);
  });
});
