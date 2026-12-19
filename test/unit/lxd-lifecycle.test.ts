import { describe, expect, it } from 'vitest';
import { createLxdDriver, StartRefusedError } from '../../src/lxd-driver.js';
import type { Exec, ExecRequest } from '../../src/exec.js';
import { FakeLxd } from '../support/fake-lxd.js';
import { PodReplacedError } from '../../src/pod-driver.js';
import { LxdInstanceNotFoundError } from '../../src/lxd-driver.js';

describe('LXD lifecycle boundaries', () => {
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
        canStart: (_name, pod) => {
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
      canStart: (_name, pod) => {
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
      canStart: (_name, pod) => {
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
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toContain('list');
  });

  it('passes a graceful stop timeout without forcing', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    };
    const driver = createLxdDriver({ project: 'default', exec, canStart: () => true });
    await driver.stop('ctr-1', { timeoutSeconds: 12 });
    expect(calls[0]?.args).toEqual([
      'LXC_ALIASES=1',
      'lxc',
      'query',
      '/1.0/instances/ctr-1/state?project=default',
      '--request',
      'PUT',
      '--data',
      '{"action":"stop","timeout":12,"force":false}',
      '--wait',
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
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toContain('list');
  });

  it('uses explicit force only for the force operations', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: '{"status":"Running","ephemeral":false}',
        stderr: '',
      });
    };
    const driver = createLxdDriver({ project: 'default', exec, canStart: () => true });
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
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toContain('list');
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
    expect(calls).toHaveLength(2);
  });

  it('unfreezes a frozen instance through its state endpoint', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: request.args?.includes('list') ? '[]' : JSON.stringify({ status: 'Frozen' }),
        stderr: '',
      });
    };
    const driver = createLxdDriver({ project: 'default', exec, canStart: () => true });
    await driver.resume('ctr-1');
    expect(calls[2]?.args).toEqual([
      'LXC_ALIASES=1',
      'lxc',
      'query',
      '/1.0/instances/ctr-1/state?project=default',
      '--request',
      'PUT',
      '--data',
      '{"action":"unfreeze"}',
      '--wait',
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
    await expect(driver.setMetadata('ctr-1', { '--help': 'x' })).rejects.toThrow();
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
