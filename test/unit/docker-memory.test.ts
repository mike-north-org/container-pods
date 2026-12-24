/**
 * Only parser-owned paired requests may dispatch a single update.
 * @see https://docs.docker.com/engine/containers/resource_constraints/
 * @see https://docs.docker.com/reference/api/engine/version/v1.47/
 */
import { it, expect, vi } from 'vitest';
import { dockerApply } from '../../src/docker/memory.js';
import { parseApplyRequest, isApplyResultForRequest } from '../../src/settings.js';
import type { ExecRequest } from '../../src/exec.js';

const mib = 1024 ** 2;
const config = {
  namespace: 'test',
  daemonId: 'fixture',
  stateDirectory: '/private',
  python: '/python',
  socket: '/socket',
  dockerd: '/bin/dockerd',
  timeoutMs: 1000,
  memorySwap: 128 * mib,
};
function request(value: number) {
  const r = parseApplyRequest({
    memoryMax: { action: 'set', value },
    cpuWeight: { action: 'clear' },
    nice: { action: 'leave' },
    extensions: { memoryMax: { action: 'set', value } },
  });
  if (!r.ok) throw Error(r.error);
  return r.value;
}
it('requires parser identity, a representable pair and fresh authority before dispatch', async () => {
  const exec = vi.fn<(r: ExecRequest) => Promise<never>>(() =>
    Promise.reject(Error('sensitive executor detail')),
  );
  const authorize = vi.fn(() => ({ exclusive: true, local: true, quiescent: true }));
  const apply = dockerApply({ ...config, exec, authorize });
  await expect(apply('pod', { ...request(64 * mib) })).rejects.toThrow();
  const expectedInstanceId = 'a'.repeat(64);
  for (const size of [0, 6 * mib - 1, 129 * mib]) {
    const r = request(size);
    const result = await apply('pod', r, { expectedInstanceId });
    expect(isApplyResultForRequest(result, r)).toBe(true);
    expect(result.memoryMax?.status).toBe('unsupported');
  }
  const r = request(64 * mib);
  for (const memorySwap of ['disabled' as const, 128 * mib]) {
    expect((await dockerApply({ ...config, exec, memorySwap })('pod', r)).memoryMax?.status).toBe(
      'unsupported',
    );
  }
  expect(exec).not.toHaveBeenCalled();
  const invalid = dockerApply({ ...config, exec, authorize, timeoutMs: 0 });
  expect((await invalid('pod', r)).memoryMax).toEqual({
    status: 'failed',
    error: 'Docker memory update not applied',
  });
  expect(exec).not.toHaveBeenCalled();
  const result = await apply('pod', r, { expectedInstanceId });
  expect(result.memoryMax).toEqual({
    status: 'failed',
    error: 'Docker memory update indeterminate',
  });
  expect(result.extensions?.memoryMax?.status).toBe('unsupported');
  expect(result.cpuWeight?.status).toBe('unsupported');
  expect(isApplyResultForRequest(result, r)).toBe(true);
  expect(exec).toHaveBeenCalledTimes(1);
  const frame = Buffer.from(exec.mock.calls[0]?.[0].stdin ?? '');
  expect(JSON.parse(frame.subarray(4).toString())).toMatchObject({
    memory: 64 * mib,
    memorySwap: 128 * mib,
    action: 'memory',
    expected: expectedInstanceId,
  });
  authorize.mockReturnValue({ exclusive: false, local: true, quiescent: true });
  expect((await apply('pod', r)).memoryMax?.status).toBe('unsupported');
  expect(exec).toHaveBeenCalledTimes(1);
});
