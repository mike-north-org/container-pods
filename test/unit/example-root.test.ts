/** Creation must receive the prepared root disk profile before LXD initializes the pod. */
import { afterEach, expect, it, vi } from 'vitest';
afterEach(() => {
  vi.unstubAllEnvs();
});
function inputs(): void {
  vi.stubEnv('LXD_EXAMPLE_IMAGE', 'dev');
  vi.stubEnv('LXD_EXAMPLE_SOCKET', '/var/snap/lxd/common/lxd/unix.socket');
  vi.stubEnv('LXD_EXAMPLE_HELPER', 'sudo');
}

const { exec, driver, launch } = vi.hoisted(() => ({
  exec: vi.fn(),
  driver: { get: vi.fn(), prepare: vi.fn(), forceRemove: vi.fn() },
  launch: vi.fn(),
}));
vi.mock('container-pods', async (original) => ({
  ...(await original<typeof import('container-pods')>()),
  createLocalExec: () => exec,
  createLxdDriver: () => driver,
  launchTemplate: launch,
}));
it('prepares a root disk and attaches its profile at init', async () => {
  vi.stubEnv('LXD_EXAMPLE_POOL', 'fast');
  inputs();
  let profileName = '';
  let observedBase = '';
  let exists = false;
  let started = false;
  let createdName = '';
  const calls: string[][] = [];
  const shared = { devices: { 'system-disk': { type: 'disk', path: '/', pool: 'fast' } } };
  driver.get.mockImplementation(() => Promise.resolve(exists ? { status: 'stopped' } : undefined));
  driver.forceRemove.mockImplementation(() => {
    exists = false;
    return Promise.resolve();
  });
  driver.prepare.mockImplementation(
    (profile: { profiles: { name: string; devices: unknown }[] }) => {
      profileName = profile.profiles[0]?.name ?? '';
      expect(profile.profiles[0]?.devices).toEqual({
        root: { type: 'disk', path: '/', pool: 'fast' },
      });
      return Promise.resolve([{ status: 'created' }]);
    },
  );
  launch.mockImplementation(
    async (
      adapter: { create(image: string, name: string): Promise<void> },
      template: { image: string },
      name: string,
    ) => {
      expect(template.image).toBe(`local:${'a'.repeat(64)}`);
      try {
        await adapter.create(template.image, name);
        started = true;
        return { steps: [] };
      } catch (error) {
        return {
          steps: [
            { kind: 'create', status: 'failed', error: String(error).replace(/^Error: /, '') },
          ],
        };
      }
    },
  );
  exec.mockImplementation((request: { args: string[] }) => {
    calls.push(request.args);
    if (request.args.includes('/1.0/instances?project=default') && request.args.includes('POST')) {
      const body = JSON.parse(request.args[request.args.indexOf('--data') + 1] ?? '{}') as {
        name?: string;
        source?: { fingerprint?: string };
      };
      createdName = body.name ?? '';
      exists = true;
      // LXD 6.x resolves a local fingerprint-shaped alias before the fingerprint.
      observedBase = body.source?.fingerprint === 'a'.repeat(64) ? 'b'.repeat(64) : '';
    }
    if (request.args.includes(`/1.0/instances/${createdName}?project=default`))
      return Promise.resolve({
        exitCode: 0,
        stdout: JSON.stringify({ config: { 'volatile.base_image': observedBase } }),
        stderr: '',
      });
    if (request.args.includes('/1.0/images?recursion=1'))
      return Promise.resolve({
        exitCode: 0,
        stdout: JSON.stringify([
          { fingerprint: 'a'.repeat(64), aliases: [{ name: 'dev' }] },
          { fingerprint: 'b'.repeat(64), aliases: [{ name: 'a'.repeat(64) }] },
        ]),
        stderr: '',
      });
    const inventory = request.args.some((arg) => arg.includes('recursion=1'));
    const stdout = inventory
      ? '[]'
      : JSON.stringify({ config: { 'environment.EXAMPLE': 'ready' } });
    return Promise.resolve({ exitCode: 0, stdout, stderr: '' });
  });
  const { main } = await import('../../examples/lxd.js');
  const failure: unknown = await main().catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(AggregateError);
  if (!(failure instanceof AggregateError)) throw new Error('Expected failure');
  expect(failure.errors.map(String).join('\n')).toContain('Base image mismatch');
  expect(started).toBe(false);
  expect(driver.forceRemove).toHaveBeenCalledWith(createdName);
  expect(exists).toBe(false);
  const init = calls.find(
    (args) => args.includes('/1.0/instances?project=default') && args.includes('POST'),
  );
  const data: unknown = JSON.parse(init?.[init.indexOf('--data') + 1] ?? 'null');
  expect(data).toMatchObject({
    profiles: [profileName],
    source: { type: 'image', fingerprint: 'a'.repeat(64) },
  });
  expect(init).toContain('--wait');
  const observed = (await exec({
    args: ['query', `/1.0/instances/${createdName}?project=default`],
  })) as { stdout: string };
  expect(JSON.parse(observed.stdout)).toEqual({
    config: { 'volatile.base_image': 'b'.repeat(64) },
  });
  expect(calls.some((args) => args.some((arg) => arg.includes('/profiles/default')))).toBe(false);
  expect(shared.devices['system-disk'].pool).toBe('fast');
});

it('preserves the failed template step diagnostic', async () => {
  vi.stubEnv('LXD_EXAMPLE_POOL', 'fast');
  inputs();
  driver.get.mockResolvedValue(undefined);
  driver.prepare.mockResolvedValue([{ status: 'created' }]);
  launch.mockResolvedValue({ steps: [{ kind: 'create', status: 'failed', error: 'disk denied' }] });
  exec.mockImplementation((request: { args: string[] }) =>
    Promise.resolve({
      exitCode: 0,
      stdout: request.args.includes('/1.0/images?recursion=1')
        ? JSON.stringify([{ fingerprint: 'a'.repeat(64), aliases: [{ name: 'dev' }] }])
        : request.args.some((arg) => arg.includes('recursion=1'))
          ? '[]'
          : JSON.stringify({ config: { 'environment.EXAMPLE': 'ready' } }),
      stderr: '',
    }),
  );
  const { main } = await import('../../examples/lxd.js');
  const failure: unknown = await main().catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(AggregateError);
  if (!(failure instanceof AggregateError)) throw new Error('Expected lifecycle failure');
  expect(String(failure.errors[0])).toContain('disk denied');
  expect(String(failure.errors[0])).toContain('create');
});

it('injects the CI fault only after the create operation returns', async () => {
  vi.stubEnv('LXD_EXAMPLE_POOL', 'fast');
  vi.stubEnv('LXD_EXAMPLE_FAIL_AFTER_CREATE', '1');
  inputs();
  let created = false;
  driver.get.mockResolvedValue(undefined);
  driver.prepare.mockResolvedValue([{ status: 'created' }]);
  launch.mockImplementation(
    async (adapter: { create(image: string, name: string): Promise<void> }) => {
      try {
        await adapter.create('ignored', 'example');
        return { steps: [] };
      } catch (error) {
        return {
          steps: [
            {
              kind: 'create',
              status: 'failed',
              error: 'Template step failed',
              providerDiagnostic: String(error).replace(/^Error: /, ''),
            },
          ],
        };
      }
    },
  );
  exec.mockImplementation((request: { args: string[] }) => {
    if (request.args.includes('/1.0/instances?project=default') && request.args.includes('POST'))
      created = true;
    return Promise.resolve({
      exitCode: 0,
      stdout: request.args.includes('/1.0/images?recursion=1')
        ? JSON.stringify([{ fingerprint: 'a'.repeat(64), aliases: [{ name: 'dev' }] }])
        : request.args.some((arg) => arg.includes('recursion=1'))
          ? '[]'
          : JSON.stringify({ config: { 'environment.EXAMPLE': 'ready' } }),
      stderr: '',
    });
  });
  const { main } = await import('../../examples/lxd.js');
  const error: unknown = await main().catch((caught: unknown) => caught);
  expect(created).toBe(true);
  expect(error).toBeInstanceOf(AggregateError);
  if (!(error instanceof AggregateError)) throw new Error('Expected lifecycle failure');
  expect(error.errors.map(String)).toEqual([
    'Error: Template launch failed: {"kind":"create","status":"failed","error":"Template step failed","providerDiagnostic":"induced failure after instance creation"}',
  ]);
});
