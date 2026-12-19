/** An indeterminate preparation can have created a profile despite its failed receipt. */
import { expect, it, vi } from 'vitest';

const { exec, driver } = vi.hoisted(() => ({
  exec: vi.fn(),
  driver: { get: vi.fn(), prepare: vi.fn(), forceRemove: vi.fn() },
}));
vi.mock('container-pods', async (original) => ({
  ...(await original<typeof import('container-pods')>()),
  createLocalExec: () => exec,
  createLxdDriver: () => driver,
}));

it.each(['inventory', 'delete'])('checks absence after an uncertain %s', async (fault) => {
  vi.stubEnv('LXD_EXAMPLE_POOL', 'fast');
  vi.stubEnv('LXD_EXAMPLE_IMAGE', 'dev');
  vi.stubEnv('LXD_EXAMPLE_SOCKET', '/var/snap/lxd/common/lxd/unix.socket');
  vi.stubEnv('LXD_EXAMPLE_HELPER', 'sudo');
  let profileName = '';
  let removed = false;
  driver.get.mockResolvedValue(undefined);
  driver.prepare.mockImplementation((profile: { profiles: { name: string }[] }) => {
    profileName = profile.profiles[0]?.name ?? '';
    return Promise.resolve([{ status: 'failed', error: 'permission denied' }]);
  });
  let failedListing = false;
  let lastWasInventory = false;
  exec.mockImplementation((request: { args: string[] }) => {
    const args = request.args;
    lastWasInventory = args.some((arg) => arg.includes('recursion=1'));
    let stdout = '';
    if (args.includes('/1.0/images?recursion=1'))
      stdout = JSON.stringify([{ fingerprint: 'a'.repeat(64), aliases: [{ name: 'dev' }] }]);
    else if (args.includes('get-default')) stdout = 'local';
    else if (args.includes('list')) stdout = JSON.stringify({ local: { Addr: 'unix://' } });
    else if (args.includes('DELETE')) {
      removed = true;
      if (fault === 'delete') return Promise.reject(new Error('delete receipt lost'));
    } else if (
      fault === 'inventory' &&
      profileName &&
      !failedListing &&
      args.some((arg) => arg.includes('recursion=1'))
    ) {
      failedListing = true;
      return Promise.reject(new Error('inventory unavailable'));
    } else if (args.some((arg) => arg.includes('recursion=1')))
      stdout = JSON.stringify(
        profileName && !removed
          ? [
              {
                name: profileName,
                config: { 'user.example-owner': profileName.replace(/-profile$/, '') },
              },
            ]
          : [],
      );
    else stdout = JSON.stringify({ config: { 'environment.EXAMPLE': 'ready' } });
    return Promise.resolve({ exitCode: 0, stdout, stderr: '' });
  });
  const { main } = await import('../../examples/lxd.js');
  const result = await main().catch((error: unknown) => error);
  expect(result).toBeInstanceOf(AggregateError);
  if (!(result instanceof AggregateError)) throw new Error('Expected lifecycle failure');
  expect(String(result.errors[0])).toContain('permission denied');
  expect(removed).toBe(true);
  expect(result.errors.map(String)).toContain(
    fault === 'inventory' ? 'Error: inventory unavailable' : 'Error: delete receipt lost',
  );
  expect(lastWasInventory).toBe(true);
});
