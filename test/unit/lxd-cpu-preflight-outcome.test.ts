/** A helper refusal before touching the live control retains the persistent setting. */
import { expect, it } from 'vitest';
import { applyCpuWeight } from '../../src/lxd/cpu-weight.js';

it('reports configured-only when namespace verification refuses before the live write', async () => {
  const instance = { type: 'container', config: {}, expanded_config: {}, profiles: [] };
  const result = await applyCpuWeight(
    () =>
      Promise.resolve({
        exitCode: 1,
        signal: null,
        stdout: 'cpu-weight-preflight-refused\n',
        stderr: 'Cannot read namespace membership',
      }),
    'default',
    'pod',
    { action: 'set', value: 100 },
    () => Promise.resolve({ instance, etag: 'tag' }),
    () => Promise.resolve('written'),
    () => Promise.resolve({ socket: '/socket', baseUrl: 'http://lxd' }),
    (path) =>
      Promise.resolve(
        path.includes('/projects/')
          ? { config: {} }
          : path.includes('/state?')
            ? { status: 'Running', pid: 123 }
            : { config: { 'raw.lxc': 'lxc.cgroup2.cpu.weight = 100' } },
      ),
  );
  expect(result).toMatchObject({
    status: 'configured-only',
    providerDiagnostic: 'Cannot read namespace membership',
  });
});
