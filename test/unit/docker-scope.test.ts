/**
 * Exact publication receipts and mutation authority across Exec.
 * @see https://docs.docker.com/reference/api/engine/version/v1.47/
 */
import { resolveCreation } from '../../src/creation-resolution.js';
import { PodReplacedError } from '../../src/pod-driver.js';
import { expect, it, vi } from 'vitest';
import {
  DockerInventoryLimitError,
  dockerScope,
  DockerUnsupportedError,
} from '../../src/docker/scope.js';
import type { ExecRequest } from '../../src/exec.js';

const config = {
  python: '/python',
  socket: '/socket',
  timeoutMs: 5000,
  stateDirectory: '/state',
  namespace: 'NS',
  daemonId: 'fixture',
  dockerd: '/trusted/dockerd',
  authorize: () => ({ local: true, exclusive: true, quiescent: true }),
};
const pod = {
  name: 'A',
  instanceId: 'a'.repeat(64),
  rawStatus: 'paused',
  creationCount: 2,
  metadata: [
    ['1', 'one'],
    ['__proto__', 'literal'],
  ],
};
/** Simulate only the framed control receipt. */
function fake(result: unknown) {
  return vi.fn((request: ExecRequest) => {
    expect(request.captureOutputBytes).toBe(true);
    const body = Buffer.from(JSON.stringify({ protocol: 1, result }));
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32BE(body.length);
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: '',
      stderr: '',
      stdoutBytes: Buffer.concat([prefix, body]),
    });
  });
}
it.each(['get', 'observeCreation'] as const)(
  '%s rejects a successful receipt for a different publication',
  async (method) => {
    const actualInstanceId = 'b'.repeat(64);
    const exec = fake({ ...pod, instanceId: actualInstanceId });
    const scope = dockerScope({ ...config, exec });
    const read = scope[method](pod.name, { expectedInstanceId: pod.instanceId });
    await expect(read).rejects.toBeInstanceOf(PodReplacedError);
    await expect(read).rejects.toMatchObject({
      expectedInstanceId: pod.instanceId,
      actualInstanceId,
    });
    expect(exec).toHaveBeenCalledTimes(1);
    await expect(
      scope[method](pod.name, { expectedInstanceId: actualInstanceId }),
    ).resolves.toMatchObject({ instanceId: actualInstanceId });
  },
);
it('keeps metadata keys literal and normalizes only known states', async () => {
  const scope = dockerScope({
    ...config,
    exec: fake([pod, { ...pod, name: 'B', instanceId: 'b'.repeat(64), rawStatus: 'future' }]),
  });
  const rows = await scope.list();
  expect(rows.map((p) => p.status)).toEqual(['frozen', 'other']);
  expect(rows[0]?.metadata['__proto__']).toBe('literal');
});
it('rejects mismatched, truncated and duplicate observations', async () => {
  for (const value of [
    { ...pod, name: 'B' },
    { ...pod, instanceId: 'abc' },
    {
      ...pod,
      metadata: [
        ['k', 'a'],
        ['k', 'b'],
      ],
    },
    false,
  ]) {
    await expect(dockerScope({ ...config, exec: fake(value) }).get('A')).rejects.toThrow();
  }
  await expect(dockerScope({ ...config, exec: fake([pod, pod]) }).list()).rejects.toThrow();
});
it('requires explicit authority and snapshots metadata before dispatch', async () => {
  const exec = fake(true).mockImplementationOnce(fake(pod));
  await expect(
    dockerScope({ ...config, exec, authorize: () => false }).setMetadata('A', {}),
  ).rejects.toThrow();
  const scope = dockerScope({ ...config, exec });
  await expect(scope.pendingOperations('../A')).rejects.toThrow();
  await expect(
    scope.setMetadata('A', {
      get bad(): string {
        throw Error('getter');
      },
    }),
  ).rejects.toMatchObject({ outcome: 'not-applied', cause: expect.any(TypeError) as unknown });
  expect(exec).not.toHaveBeenCalled();
  const entries = { key: 'line\nnext' };
  const write = scope.setMetadata('A', entries);
  entries.key = 'changed';
  await write;
  const request = exec.mock.calls[1]?.[0];
  expect(
    Buffer.from(request?.stdin ?? '')
      .subarray(4)
      .toString(),
  ).toContain(JSON.stringify([['key', 'line\nnext']]));
  expect(exec).toHaveBeenCalledTimes(2);
});

it.each([true, false])('reports complete pending observations (%s)', async (pending) => {
  const scope = dockerScope({ ...config, exec: fake(pending) });
  expect(await scope.pendingOperations('A')).toEqual({ pending, skipped: 0 });
});

it('rejects ambiguous pending receipts', async () => {
  const scope = dockerScope({ ...config, exec: fake(null) });
  await expect(scope.pendingOperations('A')).rejects.toThrow();
});
it('requires new authority after lost publication evidence', async () => {
  const exec = vi.fn(() => Promise.reject(Error('lost')));
  let permitted = true;
  const scope = dockerScope({
    ...config,
    exec,
    authorize: () => ({ local: true, exclusive: true, quiescent: permitted }),
  });
  await expect(scope.setMetadata('A', {})).rejects.toMatchObject({
    outcome: 'indeterminate',
    cause: { message: 'lost' },
  });
  permitted = false;
  await expect(scope.setMetadata('A', {})).rejects.toBeInstanceOf(DockerUnsupportedError);
  expect(exec).toHaveBeenCalledTimes(1);
});
it('rejects oversized metadata before dispatch with a definite validation error', async () => {
  const exec = fake(true);
  await expect(
    dockerScope({ ...config, exec }).setMetadata('A', { large: 'x'.repeat(4 * 1024 * 1024) }),
  ).rejects.toMatchObject({ outcome: 'not-applied', cause: expect.any(RangeError) as unknown });
  expect(exec).not.toHaveBeenCalled();
});

it('resolves against the creation snapshot with the full ID, independent of overrides', async () => {
  const exec = fake(pod);
  const scope = dockerScope({ ...config, exec });
  expect(await resolveCreation(scope, 'A', '__proto__', 'literal')).toEqual({
    status: 'matching',
    instanceId: pod.instanceId,
  });
  expect(await resolveCreation(scope, 'A', '1', 'other')).toEqual({
    status: 'different',
    instanceId: pod.instanceId,
  });
  expect((await scope.get('A'))?.creationInstanceId).toBe(pod.instanceId);
  expect(
    exec.mock.calls.map(
      ([req]) =>
        (
          JSON.parse(
            Buffer.from(req.stdin ?? '')
              .subarray(4)
              .toString(),
          ) as { action: string }
        ).action,
    ),
  ).toEqual(['creation', 'creation', 'get']);
  expect(
    await resolveCreation(dockerScope({ ...config, exec: fake(null) }), 'A', '1', 'one'),
  ).toEqual({ status: 'absent' });
});
it('refuses changes to creation keys before dispatching a writer', async () => {
  const exec = fake(pod);
  const scope = dockerScope({ ...config, exec });
  await expect(scope.setMetadata('A', { '1': 'changed', other: 'new' })).rejects.toMatchObject({
    outcome: 'not-applied',
    cause: { message: 'Docker creation metadata is immutable' },
  });
  expect(exec).toHaveBeenCalledTimes(1);
  expect(
    Buffer.from(exec.mock.calls[0]?.[0].stdin ?? '')
      .subarray(4)
      .toString(),
  ).toContain('"action":"creation"');
});
it('resolves ordinary metadata identically after forwarding, copying or JSON round trips', async () => {
  const { kind, get } = dockerScope({ ...config, exec: fake(pod) });
  const row = await get('A');
  if (!row) throw Error();
  for (const value of [
    row,
    { ...row, metadata: { ...row.metadata } },
    JSON.parse(JSON.stringify(row)) as typeof row,
  ]) {
    expect(
      await resolveCreation(
        { kind, get: () => Promise.resolve(value) },
        'A',
        '__proto__',
        'literal',
      ),
    ).toEqual({ status: 'matching', instanceId: pod.instanceId });
  }
});
it('rechecks the grant after metadata observation', async () => {
  let allowed = true;
  const exec = vi.fn((req: ExecRequest) => {
    allowed = false;
    return fake(pod)(req);
  });
  const scope = dockerScope({
    ...config,
    exec,
    authorize: () => ({ ...config.authorize(), quiescent: allowed }),
  });
  await expect(scope.setMetadata('A', { extra: 'new' })).rejects.toMatchObject({
    outcome: 'not-applied',
  });
  expect(exec).toHaveBeenCalledTimes(1);
});
it('cannot replace the caller fence with a different preflight ID', async () => {
  const exec = fake(pod);
  const expectedInstanceId = 'b'.repeat(64);
  await expect(
    dockerScope({ ...config, exec }).setMetadata('A', { extra: 'new' }, { expectedInstanceId }),
  ).rejects.toMatchObject({
    outcome: 'not-applied',
    expectedInstanceId,
    actualInstanceId: pod.instanceId,
  });
  expect(exec).toHaveBeenCalledTimes(1);
});
it('rejects an oversized merged patch before writer dispatch', async () => {
  const exec = fake({ ...pod, metadata: [['original', 'x'.repeat(1500000)]], creationCount: 1 });
  await expect(
    dockerScope({ ...config, exec }).setMetadata('A', { extra: 'y'.repeat(900000) }),
  ).rejects.toMatchObject({ outcome: 'not-applied', cause: expect.any(RangeError) as unknown });
  expect(exec).toHaveBeenCalledTimes(1);
});
it('reports oversized inventory without returning partial rows', async () => {
  await expect(
    dockerScope({ ...config, exec: fake('inventory-limit') }).list(),
  ).rejects.toBeInstanceOf(DockerInventoryLimitError);
});
