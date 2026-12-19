/** The example refuses a nonlocal default before it creates any resource. */
import { expect, it, vi } from 'vitest';

const exec =
  vi.fn<
    (request: { args: string[] }) => Promise<{ exitCode: number; stdout: string; stderr: string }>
  >();
const createDriver = vi.fn();
vi.mock('container-pods', async (importOriginal) => ({
  ...(await importOriginal<typeof import('container-pods')>()),
  createLocalExec: () => exec,
  createLxdDriver: createDriver,
}));

it('sends only remote inspection commands when the current remote is nonlocal', async () => {
  exec.mockResolvedValueOnce({ exitCode: 0, stdout: 'remote\n', stderr: '' });
  exec.mockResolvedValueOnce({
    exitCode: 0,
    stdout: JSON.stringify({ remote: { Addr: 'https://example.invalid:8443' } }),
    stderr: '',
  });
  const { main } = await import('../../examples/lxd.js');
  await expect(main()).rejects.toThrow('local');
  expect(createDriver).not.toHaveBeenCalled();
  expect(exec.mock.calls.map(([request]) => request.args)).toEqual([
    ['LXC_ALIASES=1', 'lxc', 'remote', 'get-default'],
    ['LXC_ALIASES=1', 'lxc', 'remote', 'list', '--format', 'json'],
  ]);
});
