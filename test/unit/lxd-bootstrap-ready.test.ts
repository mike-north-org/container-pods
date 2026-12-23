/** Readiness requires the local socket's trusted server identity and a supported version. */
import { expect, it } from 'vitest';
import type { Exec, ExecRequest } from '../../src/exec.js';
import { ensureBootstrapReady } from '../../src/lxd/bootstrap-ready.js';

function host(version: string, clustered = false): { exec: Exec; calls: ExecRequest[] } {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    const metadata = {
      auth: 'trusted',
      environment: { server_version: version, server_clustered: clustered },
    };
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify({ type: 'sync', status_code: 200, metadata }),
      stderr: '',
    });
  };
  return { exec, calls };
}

it('waits with the supplied timeout and verifies the local server', async () => {
  const fake = host('5.21.4');
  expect(await ensureBootstrapReady(fake.exec, 120)).toEqual({
    step: 'ready',
    status: 'already-satisfied',
    evidence: { kind: 'daemon', version: '5.21.4' },
  });
  expect(fake.calls[0]?.args).toContain('--timeout=120');
  expect(fake.calls[0]?.args).toContain('/snap/bin/lxd');
  expect(fake.calls[1]?.args).toContain('/var/snap/lxd/common/lxd/unix.socket');
});

it.each([
  ['5.20.0', false],
  ['5.21.4', true],
  ['unknown', false],
])('refuses unsupported or clustered servers', async (version, clustered) => {
  const fake = host(version, clustered);
  expect(await ensureBootstrapReady(fake.exec, 120)).toMatchObject({
    status: 'failed',
    reason: 'unsupported-daemon',
    mayHaveChanged: false,
  });
});

it.each([
  ['timed out', 'timed-out'],
  ['Error: LXD daemon not reachable after 1s timeout', 'timed-out'],
  ['Error: LXD daemon not reachable after 1m0s timeout', 'timed-out'],
  ['Error: permission denied', 'read-failed'],
])('classifies waitready failure %s without reading the daemon', async (stderr, reason) => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    return Promise.resolve({ exitCode: 1, signal: null, stdout: '', stderr });
  };
  expect(await ensureBootstrapReady(exec, 120)).toMatchObject({
    status: 'failed',
    reason,
    mayHaveChanged: false,
  });
  expect(calls).toHaveLength(1);
});

it('refuses an incomplete server response', async () => {
  const exec: Exec = () =>
    Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: '{"type":"sync","status_code":200,"metadata":{}}',
      stderr: '',
    });
  expect(await ensureBootstrapReady(exec, 120)).toMatchObject({
    status: 'failed',
    reason: 'read-failed',
    mayHaveChanged: false,
  });
});

it('does not dispatch when already aborted', async () => {
  const controller = new AbortController();
  controller.abort();
  let dispatched = false;
  const exec: Exec = () => {
    dispatched = true;
    throw new Error('unexpected');
  };
  expect(await ensureBootstrapReady(exec, 120, controller.signal)).toMatchObject({
    status: 'failed',
    reason: 'aborted',
    mayHaveChanged: false,
  });
  expect(dispatched).toBe(false);
});
