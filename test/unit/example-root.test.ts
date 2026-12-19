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
  const calls: string[][] = [];
  const shared = { devices: { 'system-disk': { type: 'disk', path: '/', pool: 'fast' } } };
  driver.get.mockResolvedValue(undefined);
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
    ) => {
      expect(template.image).toBe(`local:${'a'.repeat(64)}`);
      await adapter.create(template.image, 'example');
      throw new Error('stop test');
    },
  );
  exec.mockImplementation((request: { args: string[] }) => {
    calls.push(request.args);
    if (request.args.includes('/1.0/images?recursion=1'))
      return Promise.resolve({
        exitCode: 0,
        stdout: JSON.stringify([{ fingerprint: 'a'.repeat(64), aliases: [{ name: 'dev' }] }]),
        stderr: '',
      });
    const inventory = request.args.some((arg) => arg.includes('recursion=1'));
    const stdout = inventory
      ? '[]'
      : JSON.stringify({ config: { 'environment.EXAMPLE': 'ready' } });
    return Promise.resolve({ exitCode: 0, stdout, stderr: '' });
  });
  const { main } = await import('../../examples/lxd.js');
  await expect(main()).rejects.toThrow();
  const init = calls.find((args) => args.includes('init'));
  expect(init).toContain(profileName);
  expect(init?.filter((arg) => arg === '--profile')).toHaveLength(1);
  expect(init?.[init.indexOf('--profile') + 1]).toBe(profileName);
  expect(init).toContain(`local:${'a'.repeat(64)}`);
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
