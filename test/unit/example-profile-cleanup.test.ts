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

it('removes a matching owned profile after an uncertain create', async () => {
  let profileName = '';
  let removed = false;
  driver.get.mockResolvedValue(undefined);
  driver.prepare.mockImplementation((profile: { profiles: { name: string }[] }) => {
    profileName = profile.profiles[0]?.name ?? '';
    return Promise.resolve([{ status: 'failed' }]);
  });
  exec.mockImplementation((request: { args: string[] }) => {
    const args = request.args;
    let stdout = '';
    if (args.includes('get-default')) stdout = 'local';
    else if (args.includes('list')) stdout = JSON.stringify({ local: { Addr: 'unix://' } });
    else if (args.includes('DELETE')) removed = true;
    else if (args.some((arg) => arg.includes('recursion=1')))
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
  await expect(main()).rejects.toThrow('Pod lifecycle or cleanup failed');
  expect(removed).toBe(true);
});
