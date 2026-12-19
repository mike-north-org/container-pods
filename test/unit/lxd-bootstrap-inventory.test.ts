/** Every scoped collection must be read before inventory can establish absence. */
import { expect, it } from 'vitest';
import type { Exec, ExecRequest } from '../../src/exec.js';
import { readBootstrapInventory } from '../../src/lxd/bootstrap-inventory.js';

function fake(failPath?: string): { exec: Exec; calls: ExecRequest[] } {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    const path = request.args?.at(-1) ?? '';
    const metadata: unknown = path.endsWith('/1.0/operations?recursion=1')
      ? {}
      : path.endsWith('/1.0/projects?recursion=1')
        ? [{ name: 'default' }, { name: 'scope' }]
        : [];
    return Promise.resolve({
      exitCode: path.includes(failPath ?? 'NO_FAILURE') ? 1 : 0,
      signal: null,
      stdout: JSON.stringify({ type: 'sync', status_code: 200, metadata }),
      stderr: '',
    });
  };
  return { exec, calls };
}

it('enumerates resources in each project as well as global collections', async () => {
  const host = fake();
  const inventory = await readBootstrapInventory(host.exec);
  expect(inventory.projects).toHaveLength(2);
  for (const project of ['default', 'scope']) {
    for (const collection of [
      'profiles',
      'networks',
      'network-acls',
      'network-zones',
      'instances',
      'images',
      'images/aliases',
    ]) {
      expect(
        host.calls.some((call) =>
          call.args?.at(-1)?.includes(`/1.0/${collection}?project=${project}&recursion=1`),
        ),
      ).toBe(true);
    }
  }
  expect(
    host.calls.some((call) => call.args?.at(-1)?.endsWith('/1.0/storage-pools?recursion=1')),
  ).toBe(true);
  expect(
    host.calls.some((call) => call.args?.at(-1)?.endsWith('/1.0/operations?recursion=1')),
  ).toBe(true);
  for (const collection of ['auth/groups', 'auth/identities', 'auth/identity-provider-groups']) {
    expect(
      host.calls.some((call) => call.args?.at(-1)?.endsWith(`/1.0/${collection}?recursion=1`)),
    ).toBe(true);
  }
});

it('does not convert a failed scoped read into an empty collection', async () => {
  const host = fake('/1.0/instances?project=scope');
  await expect(readBootstrapInventory(host.exec)).rejects.toThrow();
});
