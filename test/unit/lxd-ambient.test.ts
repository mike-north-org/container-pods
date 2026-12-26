import { describe, expect, it } from 'vitest';
import { createLxdDriver } from '../../src/lxd-driver.js';
import {
  LxdAmbientInstanceNotFoundError,
  LxdAmbientWrongInstanceTypeError,
} from '../../src/index.js';
import type { Exec, ExecRequest } from '../../src/exec.js';
import { updateGuest } from '../../src/guest-update.js';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalExec } from '../../src/exec.js';
import { readFileSync } from 'node:fs';

describe('ambient LXD CLI selection', () => {
  it('refuses mixed metadata keys before invoking LXD', async () => {
    const calls: ExecRequest[] = [];
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      canStart: () => true,
      exec: (request) => {
        calls.push(request);
        return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
      },
    });
    await expect(
      driver.setMetadata('example', { 'user.label': 'value', 'limits.cpu': '2' } as Record<
        string,
        string
      >),
    ).rejects.toMatchObject({
      outcome: 'not-applied',
      cause: { message: 'Invalid LXD config' },
    });
    expect(calls).toEqual([]);
  });
  it('refuses metadata accessors without invoking them', async () => {
    const calls: ExecRequest[] = [];
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      canStart: () => true,
      exec: (request) => {
        calls.push(request);
        return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
      },
    });
    const entries = {
      get 'user.label'() {
        Object.assign(entries, { 'limits.cpu': '2' });
        return 'value';
      },
    };
    await expect(driver.setMetadata('example', entries)).rejects.toMatchObject({
      outcome: 'not-applied',
      cause: { message: 'Invalid LXD config' },
    });
    expect(calls).toEqual([]);
  });
  it('documents the exact ambient argv emitted for inventory and lifecycle calls', async () => {
    const calls: ExecRequest[] = [];
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      canStart: () => true,
      exec: (request) => {
        calls.push(request);
        return Promise.resolve({
          exitCode: 0,
          signal: null,
          stdout:
            request.args?.[0] === 'config' && request.args[1] === 'show' ? 'config: {}' : '[]',
          stderr: '',
        });
      },
    });
    await driver.list();
    await driver.get('example');
    await driver.start('example');
    await driver.restart('example');
    await driver.pause('example');
    await driver.stop('example', { timeoutSeconds: 12 });
    await driver.forceStop('example');
    await driver.remove('example');
    await driver.forceRemove('example');
    await driver.launch('images:alpine', 'example');
    await driver.create('images:alpine', 'example');
    await driver.createWithOptions('images:alpine', 'example', {
      config: { 'user.label': 'value' },
    });
    await driver.getConfiguredEnvironment('example');
    await driver.setMetadata('example', { 'user.label': 'value' });
    await driver.setEnvironment('example', { LABEL: 'value' });
    await driver.listDevices('example');
    await driver.getPinnedIPv4('example', 'eth0');
    await driver.addTunDevice('example');
    await driver.addDiskDevice('example', 'disk', { source: '/src', target: '/dst' });
    await driver.addProxyDevice('example', 'proxy', 8080);
    await driver.import('/tmp/example.tar', 'example', 'pool');
    await driver.exec('example', ['true']);
    await driver.execTerminal('example', ['sh']);
    await driver.exec('example', ['true'], { cwd: '/work', env: { LABEL: 'value' } });
    const guide = readFileSync('docs/lxd-driver.md', 'utf8');
    // The guide's complete command block is the contract, including order and executable.
    const block = guide
      .split(
        'These calls use `example` as the instance name and show a 12-second timeout:\n\n```text reference\n',
      )[1]
      ?.split('\n```')[0];
    expect(block).toBeDefined();
    const lines = block?.split('\n') ?? [];
    expect(calls).toHaveLength(24);
    expect(lines).toHaveLength(calls.length + 1);
    expect(lines.slice(0, -1)).toEqual(
      calls.map((call) => [call.command, ...(call.args ?? [])].join(' ')),
    );
    await driver.export('example', '/tmp/example.tar');
    expect(calls.at(-1)?.args?.[1]).toContain('lxc export --instance-only "$1" "$stage/archive"');
    expect(calls).toHaveLength(25);
    expect(calls.at(-1)?.command).toBe('sh');
    expect(lines.at(-1)).toBe('lxc export --instance-only NAME STAGING_PATH');
  });
  it('rejects option-shaped operands and regex lookup names before dispatch', async () => {
    const calls: ExecRequest[] = [];
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      exec: (request) => {
        calls.push(request);
        return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
      },
      canStart: () => true,
    });
    for (const attempt of [
      () => driver.get('example.test'),
      () => driver.requireInstance('example.*'),
      () => driver.get('-example'),
      () => driver.launch('-image', 'example'),
      () => driver.create('image', 'example', { config: { '-key': 'value' } }),
      () => driver.setMetadata('example', { '-key': 'value' } as Record<string, string>),
      () => driver.setEnvironment('example', { '-key': 'value' }),
      () => driver.getPinnedIPv4('example', '-nic'),
      () => driver.addProxyDevice('example', '-proxy', 8080),
      () => driver.addDiskDevice('example', '-disk', { source: '/src', target: '/dst' }),
      () => driver.addDiskDevice('example', 'disk', { source: '-src', target: '/dst' }),
      () => driver.addDiskDevice('example', 'disk', { source: '/src', target: '-dst' }),
      () => driver.import('-archive', 'example', 'pool'),
      () => driver.import('archive', 'example', '-pool'),
      () => driver.export('example', '-archive'),
      () => driver.exec('example', ['true'], { cwd: '-dir' }),
      () => driver.exec('example', ['true'], { env: { '-key': 'value' } }),
    ]) {
      const failure: unknown = await attempt().catch((error: unknown) => error);
      if (failure instanceof TypeError) expect(failure).toBeInstanceOf(TypeError);
      else
        expect(failure).toMatchObject({
          outcome: 'not-applied',
          cause: expect.any(TypeError) as TypeError,
        });
    }
    expect(calls).toEqual([]);
  });
  it.each(['launch', 'start', 'restart'] as const)(
    '%s dispatches in the fence turn or after an asynchronous decision',
    async (operation) => {
      for (const decision of ['allow', 'deny', 'async'] as const) {
        const calls: ExecRequest[] = [];
        let resolveDecision!: (allowed: boolean) => void;
        const pending = new Promise<boolean>((resolve) => {
          resolveDecision = resolve;
        });
        const driver = createLxdDriver({
          connection: { kind: 'ambient-cli' },
          exec: (request) => {
            calls.push(request);
            return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
          },
          canStart: () => (decision === 'async' ? pending : decision === 'allow'),
        });
        const result =
          operation === 'launch' ? driver.launch('image', 'example') : driver[operation]('example');
        expect(calls).toHaveLength(decision === 'allow' ? 1 : 0);
        if (decision === 'deny') await expect(result).rejects.toThrow();
        else {
          if (decision === 'async') resolveDecision(true);
          await result;
          expect(calls).toHaveLength(1);
        }
      }
    },
  );
  it('uses one unscoped client invocation for each lifecycle operation', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    };
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      exec,
      canStart: () => true,
    });
    await driver.start('example');
    await driver.stop('example', { timeoutSeconds: 12 });
    expect(calls).toEqual([
      { command: 'lxc', args: ['start', 'example'] },
      { command: 'lxc', args: ['stop', 'example', '--timeout', '12'] },
    ]);
  });

  it('uses direct CLI lifecycle commands without observations', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    };
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      exec,
      canStart: () => true,
    });
    await driver.restart('example');
    await driver.pause('example');
    await driver.forceStop('example');
    await driver.remove('example');
    expect(calls).toEqual([
      { command: 'lxc', args: ['restart', 'example'] },
      { command: 'lxc', args: ['pause', 'example'] },
      { command: 'lxc', args: ['stop', 'example', '--force'] },
      { command: 'lxc', args: ['delete', 'example'] },
    ]);
  });

  it('refuses operations requiring project context before invoking the client', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    };
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      exec,
      canStart: () => true,
    });
    await expect(driver.samples('example')).rejects.toMatchObject({
      name: 'LxdAmbientUnsupportedError',
      operation: 'samples',
      reason: 'project-unsafe-query',
    });
    await expect(driver.pendingOperations('example')).rejects.toMatchObject({
      name: 'LxdAmbientUnsupportedError',
      operation: 'pendingOperations',
      reason: 'project-context-required',
    });
    await expect(driver.resume('example')).rejects.toMatchObject({
      name: 'LxdAmbientUnsupportedError',
      operation: 'resume',
      reason: 'project-unsafe-query',
    });
    for (const operation of ['apply', 'prepare'] as const) {
      await expect(
        Reflect.apply(driver[operation].bind(driver), undefined, []),
      ).rejects.toMatchObject({
        name: 'LxdAmbientUnsupportedError',
        operation,
      });
    }
    await expect(Reflect.apply(updateGuest, undefined, [driver, 'example'])).rejects.toMatchObject({
      name: 'LxdAmbientUnsupportedError',
      operation: 'updateGuest',
    });
    await expect(
      driver.pinIPv4('example', { device: 'eth0', address: '192.0.2.1' }),
    ).rejects.toMatchObject({
      name: 'LxdAmbientUnsupportedError',
      operation: 'pinIPv4',
      reason: 'conditional-write-required',
    });
    expect(calls).toEqual([]);
  });

  it('denies a fenced start without invoking the client', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    };
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      exec,
      canStart: () => false,
    });
    await expect(driver.start('example')).rejects.toThrow();
    await expect(driver.restart('example')).rejects.toThrow();
    await expect(driver.launch('images:alpine', 'example')).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  it('passes multiple literal settings and the tun device in single calls', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    };
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      exec,
      canStart: () => true,
    });
    await driver.setMetadata('example', { 'user.one': 'a b=c', 'user.two': '-second' });
    await driver.addTunDevice('example');
    await driver.addDiskDevice('example', 'disk', { source: '/src', target: '/dst' });
    await driver.addProxyDevice('example', 'proxy', 8080);
    expect(calls).toEqual([
      {
        command: 'lxc',
        args: ['config', 'set', 'example', 'user.one=a b=c', 'user.two=-second'],
      },
      {
        command: 'lxc',
        args: [
          'config',
          'device',
          'add',
          'example',
          'tun',
          'unix-char',
          'source=/dev/net/tun',
          'path=/dev/net/tun',
        ],
      },
      {
        command: 'lxc',
        args: [
          'config',
          'device',
          'add',
          'example',
          'disk',
          'disk',
          'source=/src',
          'path=/dst',
          'readonly=false',
        ],
      },
      {
        command: 'lxc',
        args: [
          'config',
          'device',
          'add',
          'example',
          'proxy',
          'proxy',
          'listen=tcp:127.0.0.1:8080',
          'connect=tcp:127.0.0.1:8080',
        ],
      },
    ]);
  });

  it('sets all environment entries in one client invocation', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    };
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      exec,
      canStart: () => true,
    });
    await driver.setEnvironment('example', { FIRST: 'a b', SECOND: 'c=d' });
    expect(calls).toEqual([
      {
        command: 'lxc',
        args: ['config', 'set', 'example', 'environment.FIRST=a b', 'environment.SECOND=c=d'],
      },
    ]);
  });

  it('treats empty settings as a local no-op', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    };
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      exec,
      canStart: () => true,
    });
    await driver.setEnvironment('example', {});
    await driver.setMetadata('example', {});
    expect(calls).toEqual([]);
  });

  it('reads effective environment from the native config command', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: 'config:\n  environment.LABEL: hello\n  user.other: ignored\n',
        stderr: '',
      });
    };
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      exec,
      canStart: () => true,
    });
    expect(await driver.getConfiguredEnvironment('example')).toEqual({ LABEL: 'hello' });
    expect(calls).toEqual([{ command: 'lxc', args: ['config', 'show', '--expanded', 'example'] }]);
  });

  it('rejects malformed effective configuration without another call', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: 'config: [', stderr: '' });
    };
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      exec,
      canStart: () => true,
    });
    await expect(driver.getConfiguredEnvironment('example')).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });

  it('uses a bare name filter and treats an empty inventory as absent', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '[]', stderr: '' });
    };
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      exec,
      canStart: () => true,
    });
    expect(await driver.get('example')).toBeUndefined();
    expect(calls).toEqual([{ command: 'lxc', args: ['list', 'example', '--format=json'] }]);
  });

  it('reports required-instance absence without guessing a project', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '[]', stderr: '' });
    };
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      exec,
      canStart: () => true,
    });
    const error: unknown = await driver
      .requireInstance('example')
      .catch((reason: unknown) => reason);
    expect(error).toMatchObject({
      name: 'LxdAmbientInstanceNotFoundError',
      instanceName: 'example',
    });
    expect(error).toBeInstanceOf(LxdAmbientInstanceNotFoundError);
    expect(error).not.toHaveProperty('project');
    expect(calls).toHaveLength(1);
  });

  it('rejects malformed inventory without a follow-up request', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '{', stderr: '' });
    };
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      exec,
      canStart: () => true,
    });
    await expect(driver.get('example')).rejects.toMatchObject({ name: 'LxdInventoryError' });
    expect(calls).toHaveLength(1);
  });

  it('reports an exact virtual machine match rather than treating it as absent', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify([{ name: 'example', type: 'virtual-machine' }]),
        stderr: '',
      });
    };
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      exec,
      canStart: () => true,
    });
    const error: unknown = await driver.get('example').catch((reason: unknown) => reason);
    expect(error).toMatchObject({
      name: 'LxdAmbientWrongInstanceTypeError',
      instanceName: 'example',
      actualType: 'virtual-machine',
    });
    expect(error).toBeInstanceOf(LxdAmbientWrongInstanceTypeError);
    expect(error).not.toHaveProperty('project');
    expect(calls).toHaveLength(1);
  });

  it('returns inventory without inventing an instance identity', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify([
          { name: 'example', type: 'container', status: 'Stopped', config: {} },
        ]),
        stderr: '',
      });
    };
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      exec,
      canStart: () => true,
    });
    const pod = await driver.get('example');
    expect(pod).toMatchObject({ name: 'example', status: 'stopped' });
    expect(pod?.instanceId).toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it('lists containers without per-instance reads', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify([
          { name: 'example', type: 'container', status: 'Running', config: {} },
        ]),
        stderr: '',
      });
    };
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      exec,
      canStart: () => true,
    });
    expect(await driver.list()).toMatchObject([{ name: 'example', status: 'running' }]);
    expect(calls).toEqual([{ command: 'lxc', args: ['list', '--format=json'] }]);
  });

  it('does not mistake a nonmatching inventory row for the requested name', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify([
          { name: 'example-extra', type: 'container', status: 'Stopped', config: {} },
        ]),
        stderr: '',
      });
    };
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      exec,
      canStart: () => true,
    });
    expect(await driver.get('example')).toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it('rejects duplicate exact matches as ambiguous', async () => {
    const row = { name: 'example', type: 'container', status: 'Stopped', config: {} };
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify([row, row]),
        stderr: '',
      });
    };
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      exec,
      canStart: () => true,
    });
    await expect(driver.get('example')).rejects.toMatchObject({
      name: 'LxdInventoryError',
      reason: 'ambiguous',
    });
    expect(calls).toHaveLength(1);
  });

  it('resolves the client configuration independently on each invocation', async () => {
    let selected = 'remote-a/project-a';
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify([
          {
            name: 'example',
            type: 'container',
            status: 'Stopped',
            config: { 'user.namespace': selected },
          },
        ]),
        stderr: '',
      });
    };
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      exec,
      canStart: () => true,
    });
    expect((await driver.get('example'))?.metadata['user.namespace']).toBe(selected);
    selected = 'remote-b/project-b';
    expect((await driver.get('example'))?.metadata['user.namespace']).toBe(selected);
    expect(calls).toEqual([
      { command: 'lxc', args: ['list', 'example', '--format=json'] },
      { command: 'lxc', args: ['list', 'example', '--format=json'] },
    ]);
  });

  it('passes a qualified image and literal initial configuration to launch', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    };
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      exec,
      canStart: () => true,
    });
    await driver.launch('images:alpine', 'example', { config: { 'user.label': 'a b=c' } });
    expect(calls).toEqual([
      {
        command: 'lxc',
        args: ['launch', 'images:alpine', 'example', '-c', 'user.label=a b=c'],
      },
    ]);
  });

  it('initializes a qualified image with configuration in the same invocation', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    };
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      exec,
      canStart: () => true,
    });
    await driver.create('images:alpine', 'example');
    await driver.createWithOptions('images:alpine', 'example', { config: { 'user.label': 'a b' } });
    expect(calls).toEqual([
      { command: 'lxc', args: ['init', 'images:alpine', 'example'] },
      { command: 'lxc', args: ['init', 'images:alpine', 'example', '-c', 'user.label=a b'] },
    ]);
  });

  it('forwards exec environment and honours the noninteractive opt-out', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 7, signal: null, stdout: 'result', stderr: '' });
    };
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      exec,
      canStart: () => true,
    });
    expect((await driver.exec('example', ['printenv'], { env: { LABEL: 'a b=c' } })).exitCode).toBe(
      7,
    );
    await driver.exec('example', ['true'], { forceNoninteractive: false });
    expect(calls).toEqual([
      {
        command: 'lxc',
        args: [
          'exec',
          'example',
          '--force-noninteractive',
          '--env',
          'LABEL=a b=c',
          '--',
          'printenv',
        ],
      },
      { command: 'lxc', args: ['exec', 'example', '--', 'true'] },
    ]);
  });

  it('fails locally when streaming transport is unavailable', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    };
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      exec,
      canStart: () => true,
    });
    await expect(driver.execStream('example', ['true'], {}, () => {})).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  it('streams through one unscoped client invocation', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = () => {
      throw new Error('buffered transport used');
    };
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      exec,
      canStart: () => true,
      streamingExec: async (request, sink) => {
        calls.push(request);
        await sink('stdout', new TextEncoder().encode('output'));
        return { exitCode: 0, signal: null };
      },
    });
    const chunks: string[] = [];
    await driver.execStream('example', ['true'], {}, (_channel, chunk) => {
      chunks.push(new TextDecoder().decode(chunk));
    });
    expect(chunks).toEqual(['output']);
    expect(calls).toEqual([
      { command: 'lxc', args: ['exec', 'example', '--force-noninteractive', '--', 'true'] },
    ]);
  });

  it('uses a single interactive client invocation for terminal execution', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    };
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      exec,
      canStart: () => true,
    });
    await driver.execTerminal('example', ['sh'], { cwd: '/work' });
    expect(calls).toEqual([
      {
        command: 'lxc',
        args: ['exec', 'example', '--force-interactive', '--cwd', '/work', '--', 'sh'],
      },
    ]);
  });

  it.each(['', '-example'])('rejects unsafe instance name %j without a call', async (name) => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    };
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      exec,
      canStart: () => true,
    });
    await expect(driver.start(name)).rejects.toMatchObject({
      outcome: 'not-applied',
      cause: expect.any(TypeError) as TypeError,
    });
    expect(calls).toEqual([]);
  });

  it('refuses an identity-conditioned start without a call', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    };
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      exec,
      canStart: () => true,
    });
    await expect(driver.start('example', { expectedInstanceId: 'old' })).rejects.toMatchObject({
      name: 'LxdAmbientUnsupportedError',
      operation: 'start',
      reason: 'identity-required',
    });
    expect(calls).toEqual([]);
  });

  it('surfaces force-delete diagnostics without a retry or follow-up observation', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 1, signal: null, stdout: '', stderr: 'deletion denied' });
    };
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      exec,
      canStart: () => true,
    });
    await expect(driver.forceRemove('example')).rejects.toMatchObject({
      outcome: 'indeterminate',
      message: 'lxc failed',
      providerDiagnostic: 'deletion denied',
    });
    expect(calls).toEqual([{ command: 'lxc', args: ['delete', '--force', 'example'] }]);
  });

  it('propagates executor rejection without retrying', async () => {
    const failure = new Error('transport failed');
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.reject(failure);
    };
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      exec,
      canStart: () => true,
    });
    await expect(driver.start('example')).rejects.toMatchObject({
      outcome: 'indeterminate',
      cause: failure,
    });
    expect(calls).toHaveLength(1);
  });

  it('reports capabilities without invoking the client', () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    };
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      exec,
      canStart: () => true,
    });
    expect(driver.capabilities()).toEqual(['pause']);
    expect(calls).toEqual([]);
  });

  it('rejects a mixed ambient project at construction', () => {
    const exec: Exec = () => Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    const options = {
      connection: { kind: 'ambient-cli' as const },
      project: 'chosen',
      exec,
      canStart: () => true,
    };
    expect(() => {
      Reflect.apply(createLxdDriver, undefined, [options]);
    }).toThrow(TypeError);
  });

  it('rejects an identity-aware start fence at construction', () => {
    const exec: Exec = () => Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    const options = {
      connection: { kind: 'ambient-cli' as const },
      exec,
      canStart: () => true,
      canStartIdentity: () => true,
    };
    expect(() => {
      Reflect.apply(createLxdDriver, undefined, [options]);
    }).toThrow(TypeError);
  });

  it('imports into the selected pool and lists devices using one call each', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: 'eth0\ntun\n', stderr: '' });
    };
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      exec,
      canStart: () => true,
    });
    await driver.import('/tmp/example.tar', 'example', 'pool');
    expect(await driver.listDevices('example')).toEqual(['eth0', 'tun']);
    expect(calls).toEqual([
      {
        command: 'lxc',
        args: ['import', '/tmp/example.tar', 'example', '--storage', 'pool'],
      },
      { command: 'lxc', args: ['config', 'device', 'list', 'example'] },
    ]);
  });

  it('rejects an archive that could be parsed as a remote selector', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    };
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      exec,
      canStart: () => true,
    });
    await expect(driver.import('remote:', 'example', 'pool')).rejects.toMatchObject({
      outcome: 'not-applied',
      cause: expect.any(TypeError) as TypeError,
    });
    expect(calls).toEqual([]);
  });

  it('reads a configured device address with one native CLI call', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '192.0.2.1\n', stderr: '' });
    };
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      exec,
      canStart: () => true,
    });
    expect(await driver.getPinnedIPv4('example', 'eth0')).toBe('192.0.2.1');
    expect(calls).toEqual([
      {
        command: 'lxc',
        args: ['config', 'device', 'get', 'example', 'eth0', 'ipv4.address'],
      },
    ]);
  });

  it('exports through one private staging request without a project override', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    };
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      exec,
      canStart: () => true,
    });
    await driver.export('example', '/tmp/example.tar');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.command).toBe('sh');
    expect(calls[0]?.args?.[1]).toContain('--instance-only');
    expect(calls[0]?.args?.[1]).not.toContain('--project');
    expect(calls[0]?.args?.[1]).not.toContain('LXC_ALIASES');
    expect(calls[0]?.args).toContain('/tmp/example.tar');
  });

  it('does not launch when the supplied signal is already cancelled', async () => {
    const calls: ExecRequest[] = [];
    const exec: Exec = (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    };
    const driver = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      exec,
      canStart: () => true,
    });
    const controller = new AbortController();
    controller.abort(new Error('cancelled'));
    await expect(
      driver.launch('images:alpine', 'example', { signal: controller.signal }),
    ).rejects.toMatchObject({ outcome: 'not-applied', cause: controller.signal.reason as unknown });
    expect(calls).toEqual([]);
  });

  it.each([0, 1])('publishes only successful exports (client exit %i)', async (exitCode) => {
    const directory = await mkdtemp(join(tmpdir(), 'container-pods-ambient-'));
    try {
      const archive = join(directory, 'archive');
      await writeFile(archive, 'original');
      await writeFile(
        join(directory, 'lxc'),
        `#!/bin/sh\n[ "$1 $2 $3" = 'export --instance-only example' ] || exit 2\nprintf exported > "$4"\nexit ${String(exitCode)}\n`,
        { mode: 0o755 },
      );
      if (process.platform === 'darwin') {
        await writeFile(join(directory, 'mv'), '#!/bin/sh\nexec gmv "$@"\n', { mode: 0o755 });
      }
      const local = createLocalExec();
      const calls: ExecRequest[] = [];
      const driver = createLxdDriver({
        connection: { kind: 'ambient-cli' },
        canStart: () => true,
        exec: (request) => {
          calls.push(request);
          return local({
            ...request,
            env: { PATH: `${directory}:${process.env.PATH ?? '/usr/bin:/bin'}` },
          });
        },
      });
      if (exitCode === 0) await driver.export('example', archive);
      else await expect(driver.export('example', archive)).rejects.toThrow('lxc export failed');
      expect(await readFile(archive, 'utf8')).toBe(exitCode === 0 ? 'exported' : 'original');
      expect(
        (await readdir(directory)).filter((name) => name.startsWith('.container-pods-export.')),
      ).toEqual([]);
      expect(calls).toHaveLength(1);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
