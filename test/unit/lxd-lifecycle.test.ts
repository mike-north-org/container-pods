import { describe, expect, it } from 'vitest';
import {
  createLxdDriver,
  LxdForceRemovePartialError,
  StartRefusedError,
} from '../../src/lxd-driver.js';
import type { Exec, ExecRequest } from '../../src/exec.js';

describe('LXD lifecycle boundaries', () => {
  it('pins explicit connections without transport discovery', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    };
    const driver = createLxdDriver({
      project: 'chosen',
      connection: { remote: 'node', endpoint: { kind: 'unix', socketPath: '/run/lxd/socket' } },
      exec,
      canStart: () => true,
    });
    await driver.start('ctr-1');
    await driver.remove('ctr-1');
    expect(calls).toEqual([
      {
        command: 'env',
        args: ['LXC_ALIASES=1', 'lxc', '--project', 'chosen', 'start', '--', 'node:ctr-1'],
      },
      {
        command: 'env',
        args: [
          'LXC_ALIASES=1',
          'lxc',
          'query',
          'node:/1.0/instances/ctr-1?project=chosen',
          '--request',
          'DELETE',
          '--wait',
        ],
      },
    ]);
  });
  it.each(['123', 'trailing-'])(
    'manages an existing name %s while refusing creation',
    async (name) => {
      const calls: ExecRequest[] = [];
      const exec: Exec = (request) => {
        calls.push(request);
        return Promise.resolve({
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify([{ name, type: 'container', status: 'Stopped', config: {} }]),
          stderr: '',
        });
      };
      const driver = createLxdDriver({ project: 'default', exec, canStart: () => true });
      expect((await driver.get(name))?.name).toBe(name);
      await driver.start(name);
      await driver.stop(name, { timeoutSeconds: 1 });
      await driver.exec(name, ['true']);
      await driver.remove(name);
      await expect(driver.create('image', name)).rejects.toThrow();
      expect(calls).toHaveLength(5);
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
    const exec: Exec = (request) => {
      calls.push(request);
      if (calls.length === 3) return Promise.reject(cause);
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: '{"status":"Running","ephemeral":false}',
        stderr: '',
      });
    };
    const driver = createLxdDriver({ project: 'default', exec, canStart: () => true });
    const error: unknown = await driver.forceRemove('ctr-1').catch((value: unknown) => value);
    expect(error).toBeInstanceOf(LxdForceRemovePartialError);
    expect(error).toMatchObject({ instanceName: 'ctr-1', cause });
    expect(calls).toHaveLength(3);
  });
  it('refuses a fenced start before executing a command', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    };
    const driver = createLxdDriver({ project: 'default', exec, canStart: () => false });
    await expect(driver.start('ctr-1')).rejects.toBeInstanceOf(StartRefusedError);
    expect(calls).toHaveLength(0);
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

  it('fences launch and restart before executing commands', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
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

  it('does not query or unfreeze when resume is fenced', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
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
        stdout: JSON.stringify({ status: 'Stopped' }),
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
        stdout: JSON.stringify({ status: 'Frozen' }),
        stderr: '',
      });
    };
    const driver = createLxdDriver({ project: 'default', exec, canStart: () => true });
    await driver.resume('ctr-1');
    expect(calls[1]?.args).toEqual([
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
