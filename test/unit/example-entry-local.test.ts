/** The actual driver retains local targeting throughout the example. */
import { afterEach, expect, it, vi } from 'vitest';
import { FakeLxd } from '../support/fake-lxd.js';
import type { ExecRequest, ExecResult } from '../../src/index.js';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fake = vi.hoisted(() => ({ exec: vi.fn() }));
let personalConfig = '';
vi.mock('container-pods', async (original) => ({
  ...(await original<typeof import('container-pods')>()),
  createLocalExec: () => fake.exec,
}));
afterEach(() => {
  vi.unstubAllEnvs();
  if (personalConfig) rmSync(personalConfig, { recursive: true, force: true });
  personalConfig = '';
});

it('rejects a dollar in TMPDIR before any LXD request and removes its directory', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'team$shared-'));
  try {
    vi.stubEnv('TMPDIR', parent);
    vi.stubEnv('LXD_EXAMPLE_POOL', 'fast');
    vi.stubEnv('LXD_EXAMPLE_IMAGE', 'dev');
    vi.stubEnv('LXD_EXAMPLE_SOCKET', '/local/unix.socket');
    vi.stubEnv('LXD_EXAMPLE_HELPER', 'direct');
    fake.exec.mockClear();
    const { main } = await import('../../examples/lxd.js');
    const failure: unknown = await main().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AggregateError);
    if (!(failure instanceof AggregateError)) throw new Error('Expected failure');
    expect(failure.errors.map(String)).toEqual([
      'Error: TMPDIR is incompatible: LXD_CONF cannot contain $',
    ]);
    expect(fake.exec).not.toHaveBeenCalled();
    expect(readdirSync(parent)).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
    rmSync(parent, { recursive: true, force: true });
  }
});

it('pins all writes and HTTP apply after the configured default changes', async () => {
  vi.stubEnv('LXD_EXAMPLE_POOL', 'fast');
  vi.stubEnv('LXD_EXAMPLE_IMAGE', 'dev');
  vi.stubEnv('LXD_EXAMPLE_SOCKET', '/var/snap/lxd/common/lxd/unix.socket');
  vi.stubEnv('LXD_EXAMPLE_HELPER', 'sudo');
  personalConfig = mkdtempSync(join(tmpdir(), 'personal-lxd-'));
  writeFileSync(join(personalConfig, 'config.yml'), 'default-remote: local\n');
  vi.stubEnv('LXD_CONF', personalConfig);
  const host = new FakeLxd();
  const calls: ExecRequest[] = [];
  const result = (stdout = ''): ExecResult => ({ exitCode: 0, stdout, stderr: '', signal: null });
  let switched = false;
  let baseRead = false;
  let profile: Record<string, unknown> | undefined;
  let ownedConfig = '';
  const shared = {
    name: 'default',
    devices: { 'system-disk': { type: 'disk', path: '/', pool: 'fast' } },
  };
  fake.exec.mockImplementation((request: ExecRequest) => {
    calls.push(request);
    const args = [...(request.args ?? [])];
    if (request.command === 'printenv')
      return Promise.resolve(
        args[0] === 'LXD_SOCKET' || args[0] === 'LXD_CONF'
          ? result(`${request.env?.[args[0]] ?? ''}\n`)
          : { ...result(), exitCode: 1 },
      );
    if (request.command === 'which') return Promise.resolve(result('/usr/bin/lxc\n'));
    if (request.command === 'readlink') return Promise.resolve(result('/usr/bin/lxc\n'));
    if (request.command === 'curl') {
      if (args.includes('POST') && args.at(-1)?.includes('/1.0/profiles')) {
        profile = JSON.parse(String(request.stdin)) as Record<string, unknown>;
        return Promise.resolve(result('HTTP/1.1 200 OK\r\n\r\n{"type":"sync"}'));
      }
      if (args.includes('PATCH'))
        return Promise.resolve({ ...result('HTTP/1.1 500 Error\r\n\r\n{}'), exitCode: 22 });
      return host.exec(request);
    }
    if (request.command !== 'env' || args[1] !== 'lxc') throw new Error('Unexpected command');
    if (!ownedConfig) ownedConfig = request.env?.LXD_CONF ?? '';
    if (!ownedConfig || ownedConfig === personalConfig || request.env?.LXD_CONF !== ownedConfig)
      throw new Error('Wrong client configuration');
    if (!readFileSync(join(ownedConfig, 'config.yml'), 'utf8').includes('default-remote: local'))
      throw new Error('Nonlocal configuration');
    if (switched && !args.includes('--force-local')) throw new Error('Nonlocal daemon selected');
    if (request.env.LXD_SOCKET !== '/var/snap/lxd/common/lxd/unix.socket')
      throw new Error('Wrong local daemon socket');
    if (args.includes('remote') && args.includes('list'))
      return Promise.resolve(result(JSON.stringify({ local: { Addr: 'unix://' } })));
    if (args.includes('/1.0/images?recursion=1'))
      return Promise.resolve(
        result(JSON.stringify([{ fingerprint: 'a'.repeat(64), aliases: [{ name: 'dev' }] }])),
      );
    if (args.some((arg) => arg.includes('recursion=1'))) {
      switched = true;
      writeFileSync(join(personalConfig, 'config.yml'), 'default-remote: remote\n');
      return Promise.resolve(result(JSON.stringify(profile ? [shared, profile] : [shared])));
    }
    if (args.includes('POST') && args.some((arg) => arg.includes('/1.0/profiles'))) {
      profile = JSON.parse(args[args.indexOf('--data') + 1] ?? '') as Record<string, unknown>;
      return Promise.resolve(result());
    }
    if (args.includes('POST') && args.includes('/1.0/instances?project=default')) {
      const body = JSON.parse(args[args.indexOf('--data') + 1] ?? '{}') as {
        name: string;
        profiles: string[];
      };
      return host.exec({
        ...request,
        args: ['LXC_ALIASES=1', 'lxc', '--project', 'default', 'init', '--', 'image', body.name],
      });
    }
    if (args.includes('DELETE') && args.some((arg) => arg.includes('/1.0/profiles/'))) {
      profile = undefined;
      return Promise.resolve(result());
    }
    if (args.some((arg) => arg.includes('/1.0/profiles/')))
      return Promise.resolve(result(JSON.stringify(profile)));
    if (!baseRead && args.some((arg) => /^\/1\.0\/instances\/[^/]+\?project=default$/.test(arg))) {
      baseRead = true;
      return Promise.resolve(
        result(JSON.stringify({ config: { 'volatile.base_image': 'a'.repeat(64) } })),
      );
    }
    if (args.includes('exec')) return Promise.resolve(result('ready\n'));
    const force = args.indexOf('--force-local');
    if (force >= 0) args.splice(force, 1);
    const init = args.indexOf('init');
    if (init >= 0) args.splice(init + 1, 2);
    return host.exec({ ...request, args });
  });
  const { main } = await import('../../examples/lxd.js');
  const failure: unknown = await main().catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(AggregateError);
  if (!(failure instanceof AggregateError)) throw new Error('Expected lifecycle failure');
  expect(failure.errors.map(String)).toEqual(['Error: LXD write failed']);
  expect(failure.errors[0]).toMatchObject({ providerDiagnostic: '{}' });
  const cli = calls.filter((request) => request.command === 'env' && request.args?.[1] === 'lxc');
  expect(cli.every((request) => request.args?.includes('--force-local'))).toBe(true);
  expect(cli.every((request) => request.env?.LXD_CONF === ownedConfig)).toBe(true);
  expect(existsSync(ownedConfig)).toBe(false);
  expect(readFileSync(join(personalConfig, 'config.yml'), 'utf8')).toBe('default-remote: remote\n');
  expect(cli.some((request) => request.args?.includes('POST'))).toBe(true);
  const init = cli.find(
    (request) =>
      request.args?.includes('/1.0/instances?project=default') && request.args.includes('POST'),
  );
  const body = JSON.parse(init?.args?.[init.args.indexOf('--data') + 1] ?? '{}') as {
    name?: string;
    profiles?: string[];
  };
  const name = body.name;
  const ownedProfile = body.profiles?.[0];
  expect(name).toMatch(/^example-/);
  expect(ownedProfile).toBe(`${name ?? ''}-profile`);
  expect(
    calls.some(
      (request) =>
        request.command === 'curl' && request.stdin === '{"action":"start","stateful":false}',
    ),
  ).toBe(true);
  expect(
    calls.some(
      (request) =>
        request.command === 'curl' &&
        request.args?.includes('DELETE') &&
        request.args.some((arg) => arg.includes('/instances/')),
    ),
  ).toBe(true);
  expect(
    cli.some(
      (request) =>
        request.args?.includes('DELETE') && request.args.some((arg) => arg.includes('/profiles/')),
    ),
  ).toBe(true);
  expect(
    cli.some(
      (request) =>
        request.args?.includes('--request') &&
        request.args.some((arg) => arg.includes('/profiles/default')),
    ),
  ).toBe(false);
  expect(shared.devices['system-disk'].pool).toBe('fast');
  expect(profile).toBeUndefined();
  expect(
    cli.some(
      (request) =>
        request.args?.includes(`/1.0/profiles/${ownedProfile ?? ''}?project=default`) &&
        request.args.includes('DELETE'),
    ),
  ).toBe(true);
  const instancePath = `/1.0/instances/${name ?? ''}`;
  expect(
    calls.some(
      (request) =>
        request.command === 'curl' &&
        request.args?.at(-1)?.includes(`${instancePath}/state?project=default`) &&
        request.stdin === '{"action":"stop","force":true}',
    ),
  ).toBe(true);
  expect(
    calls.some(
      (request) =>
        request.command === 'curl' &&
        request.args?.at(-1)?.includes(`${instancePath}?project=default`) &&
        request.args.includes('DELETE'),
    ),
  ).toBe(true);
  const inventory = await host.exec({
    command: 'env',
    args: [
      'LXC_ALIASES=1',
      'lxc',
      '--project',
      'default',
      'list',
      '--format',
      'json',
      '--',
      `^${name ?? ''}$`,
    ],
  });
  expect(JSON.parse(inventory.stdout)).toEqual([]);
  const http = calls.find(
    (request) => request.command === 'curl' && request.args?.includes('PATCH'),
  );
  expect(http?.args).toContain('/var/snap/lxd/common/lxd/unix.socket');
});
