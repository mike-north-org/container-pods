/** Creation must receive the prepared root disk profile before LXD initializes the pod. */
import { expect, it, vi } from 'vitest';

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
  let profileName = '';
  const calls: string[][] = [];
  driver.get.mockResolvedValue(undefined);
  driver.prepare.mockImplementation(
    (profile: { profiles: { name: string; devices: unknown }[] }) => {
      profileName = profile.profiles[0]?.name ?? '';
      expect(profile.profiles[0]?.devices).toEqual({
        root: { type: 'disk', path: '/', pool: 'default' },
      });
      return Promise.resolve([{ status: 'created' }]);
    },
  );
  launch.mockImplementation(
    async (adapter: { create(image: string, name: string): Promise<void> }) => {
      await adapter.create('ubuntu-minimal:24.04', 'example');
      throw new Error('stop test');
    },
  );
  exec.mockImplementation((request: { args: string[] }) => {
    calls.push(request.args);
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
  expect(init).toContain('--profile');
});

it('preserves the failed template step diagnostic', async () => {
  driver.get.mockResolvedValue(undefined);
  driver.prepare.mockResolvedValue([{ status: 'created' }]);
  launch.mockResolvedValue({ steps: [{ kind: 'create', status: 'failed', error: 'disk denied' }] });
  exec.mockImplementation((request: { args: string[] }) =>
    Promise.resolve({
      exitCode: 0,
      stdout: request.args.some((arg) => arg.includes('recursion=1'))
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
