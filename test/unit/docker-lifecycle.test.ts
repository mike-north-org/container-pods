/**
 * Verify admission and the absence of implicit escalation.
 * @see https://docs.docker.com/reference/api/engine/version/v1.47/
 */
import { expect, it, vi } from 'vitest';
import { dockerLifecycle } from '../../src/docker/lifecycle.js';
import { PodReplacedError, StartRefusedError } from '../../src/pod-driver.js';
import type { ExecRequest } from '../../src/exec.js';
import { podDriverConformance } from '../../src/conformance.js';
import type { PodDriver } from '../../src/pod-driver.js';
import { DockerTransportError } from '../../src/docker/transport.js';
const id = 'a'.repeat(64);
const config = {
  socket: '/socket',
  python: '/python',
  stateDirectory: '/state',
  timeoutMs: 1000,
  namespace: 'test',
  daemonId: 'fixture',
  dockerd: '/trusted/dockerd',
  authorize: () => ({ local: true, exclusive: true, quiescent: true }),
  command: ['/fixture'],
  stopSignal: 'TERM' as const,
  timeoutSeconds: 1,
  canStart: () => true,
};
function receipt(result: unknown) {
  const data = Buffer.from(JSON.stringify({ protocol: 1, result })),
    header = Buffer.alloc(4);
  header.writeUInt32BE(data.length);
  return Promise.resolve({
    exitCode: 0,
    signal: null,
    stdout: '',
    stderr: '',
    stdoutBytes: Buffer.concat([header, data]),
  });
}
it('rejects unsafe create inputs and denied launch before Exec', async () => {
  const exec = vi.fn(() => receipt(false));
  const d = dockerLifecycle({ ...config, exec, canStart: () => false });
  await expect(d.launch('example:tag', 'pod')).rejects.toBeInstanceOf(StartRefusedError);
  await expect(d.create('../image', 'pod')).rejects.toThrow();
  expect(() => dockerLifecycle({ ...config, exec, stopSignal: 'KILL' as 'TERM' })).toThrow();
  expect(() => dockerLifecycle({ ...config, exec, command: ['', 'bad'] })).toThrow();
  expect(exec).not.toHaveBeenCalled();
});
it('pins the observed identity across a fence and rejects a replacement', async () => {
  const exec = vi.fn((r: ExecRequest) => {
    const data = Buffer.from(r.stdin ?? '')
      .subarray(4)
      .toString();
    if (data.includes('"action":"get"'))
      return receipt({ name: 'pod', instanceId: id, metadata: [], rawStatus: 'created' });
    return receipt({ replaced: 'b'.repeat(64) });
  });
  const fence = vi.fn(() => true);
  await expect(
    dockerLifecycle({ ...config, exec, canStartIdentity: fence }).start('pod'),
  ).rejects.toBeInstanceOf(PodReplacedError);
  expect(fence).toHaveBeenCalledWith({ name: 'pod', instanceId: id });
  expect(Buffer.from(exec.mock.calls[1]?.[0].stdin ?? '').toString()).toContain(id);
});
it('never dispatches a second write after uncertain graceful stop', async () => {
  const exec = vi.fn(() => Promise.reject(Error('lost')));
  await expect(
    dockerLifecycle({ ...config, exec }).stop('pod', { timeoutSeconds: 1 }),
  ).rejects.toThrow();
  expect(exec).toHaveBeenCalledTimes(1);
});

it('C19 attributes a failed graceful request without force', async () => {
  const contract = podDriverConformance.find((c) => c.id === 'C19');
  if (!contract) throw Error('Missing C19');
  let injected = false,
    forces = 0,
    prepared = false;
  const driver = dockerLifecycle({
    ...config,
    exec: (request) => {
      const frame = Buffer.from(request.stdin ?? '')
        .subarray(4)
        .toString();
      if (frame.includes('"action":"get"'))
        return receipt({ name: 'pod', instanceId: id, metadata: [], rawStatus: 'running' });
      if (frame.includes('"verb":"forceStop"')) forces++;
      if (prepared && frame.includes('"verb":"stop"')) {
        injected = true;
        return Promise.reject(Error('lost'));
      }
      return receipt(id);
    },
  });
  await contract.run({
    driver: driver as PodDriver,
    name: 'pod',
    image: 'example:tag',
    timeoutSeconds: 1,
    prepare: () => {
      prepared = true;
    },
    forceStopAttempts: () => forces,
    isInjectedStopFailure: (error) => injected && error instanceof DockerTransportError,
  });
});
