/**
 * Docker observation contracts at the executor boundary.
 * @see https://docs.docker.com/reference/api/engine/version/v1.47/
 * @see https://github.com/moby/moby/blob/docker-v29.10.1/api/types/container/stats.go
 */
import { expect, it, vi } from 'vitest';
import { dockerObservations } from '../../src/docker/observations.js';
import { DockerUnsupportedError } from '../../src/docker/scope.js';
import type { ExecRequest } from '../../src/exec.js';

const base = {
  python: '/python',
  socket: '/socket',
  stateDirectory: '/state',
  timeoutMs: 5000,
  namespace: 'test',
  daemonId: 'fixture',
};
it('reports mechanisms and refuses both archive directions without touching the node', async () => {
  const exec = vi.fn(() => Promise.reject(Error('unexpected')));
  const d = dockerObservations({ ...base, exec });
  expect(d.capabilities()).toEqual(['pause', 'memory-cap']);
  await expect(d.export('pod', '/out')).rejects.toBeInstanceOf(DockerUnsupportedError);
  await expect(d.import('/in', 'pod', 'pool')).rejects.toBeInstanceOf(DockerUnsupportedError);
  await expect(d.samples('../pod')).rejects.toThrow();
  expect(exec).not.toHaveBeenCalled();
});

it('retains uint64 CPU precision and omits unproven zero and rejects malformed counter receipts', async () => {
  let value: unknown;
  const exec = vi.fn((req: ExecRequest) => {
    expect(
      JSON.parse(
        Buffer.from(req.stdin ?? '')
          .subarray(4)
          .toString(),
      ),
    ).toMatchObject({ operation: 'scope', action: 'samples', name: 'pod' });
    const data = Buffer.from(JSON.stringify({ protocol: 1, result: value }));
    const size = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: '',
      stderr: '',
      stdoutBytes: Buffer.concat([size, data]),
    });
  });
  const driver = dockerObservations({ ...base, exec });
  value = { cpu: '18446744073709551615', memory: 0 };
  expect(await driver.samples('pod')).toEqual({ cpuNanoseconds: 2n ** 64n - 1n });
  value = 'unsupported';
  await expect(driver.samples('pod')).rejects.toBeInstanceOf(DockerUnsupportedError);
  value = { replaced: null };
  await expect(driver.samples('pod', { expectedInstanceId: 'a'.repeat(64) })).rejects.toMatchObject(
    { name: 'PodReplacedError', actualInstanceId: undefined },
  );
  value = {};
  expect(await driver.samples('pod')).toEqual({});
  for (value of [
    null,
    [],
    { cpu: 1 },
    { cpu: '-1' },
    { cpu: '01' },
    { cpu: '18446744073709551616' },
    { memory: 2 ** 53 },
    { memory: -1 },
    { memory: 1.5 },
    { swap: 0 },
  ])
    await expect(driver.samples('pod')).rejects.toThrow();
});
