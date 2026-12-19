/** Access verification distinguishes account, effective group and socket trust. */
import { expect, it } from 'vitest';
import { verifyBootstrapAccess } from '../../src/lxd/bootstrap-access.js';
import type { Exec } from '../../src/exec.js';

function session(uid: string, groups: string, reply: string): Exec {
  return (request) =>
    Promise.resolve({
      exitCode: 0,
      signal: null,
      stderr: '',
      stdout: request.command === 'id' ? (request.args?.[0] === '-u' ? uid : groups) : reply,
    });
}
const trusted = JSON.stringify({
  metadata: {
    auth: 'trusted',
    environment: {
      server_version: '5.21.4',
      certificate_fingerprint: 'fingerprint-a',
      server_pid: 42,
    },
  },
});
const options = {
  account: 'worker',
  group: 'lxd',
  uid: '1001',
  gid: '125',
  daemonVersion: '5.21.4',
  daemonFingerprint: 'fingerprint-a',
  daemonPid: 42,
};

it('verifies effective credentials and a trusted local daemon response', async () => {
  const result = await verifyBootstrapAccess(session('1001\n', '1001 125\n', trusted), options);
  expect(result).toEqual({
    step: 'verify-access',
    status: 'already-satisfied',
    evidence: { kind: 'access', account: 'worker', group: 'lxd' },
  });
});

it('refuses a trusted response from a different daemon with the same version', async () => {
  const other = JSON.stringify({
    metadata: {
      auth: 'trusted',
      environment: {
        server_version: '5.21.4',
        certificate_fingerprint: 'fingerprint-b',
        server_pid: 42,
      },
    },
  });
  expect(
    await verifyBootstrapAccess(session('1001\n', '1001 125\n', other), options),
  ).toMatchObject({ status: 'failed', reason: 'read-failed', mayHaveChanged: false });
});

it('refuses a different daemon process even with the same certificate', async () => {
  const other = JSON.stringify({
    metadata: {
      auth: 'trusted',
      environment: {
        server_version: '5.21.4',
        certificate_fingerprint: 'fingerprint-a',
        server_pid: 43,
      },
    },
  });
  expect(
    await verifyBootstrapAccess(session('1001\n', '1001 125\n', other), options),
  ).toMatchObject({ status: 'failed', reason: 'read-failed' });
});

it('ignores curl configuration and proxy settings for the socket query', async () => {
  const calls: import('../../src/exec.js').ExecRequest[] = [];
  const underlying = session('1001\n', '1001 125\n', trusted);
  const exec: Exec = (request) => {
    calls.push(request);
    return underlying(request);
  };
  await verifyBootstrapAccess(exec, options);
  const request = calls.find((call) => call.command === 'curl');
  expect(request?.args?.[0]).toBe('--disable');
  expect(request?.args).toContain('--noproxy');
});

it('does not dispatch an already-aborted access check', async () => {
  const controller = new AbortController();
  controller.abort();
  let called = false;
  const exec: Exec = () => {
    called = true;
    throw new Error('unexpected');
  };
  expect(
    await verifyBootstrapAccess(exec, { ...options, signal: controller.signal }),
  ).toMatchObject({ status: 'failed', reason: 'aborted', mayHaveChanged: false });
  expect(called).toBe(false);
});

it('does not label an unavailable socket as a permission denial', async () => {
  const underlying = session('1001\n', '1001 125\n', trusted);
  const exec: Exec = (request) =>
    request.command === 'curl'
      ? Promise.resolve({ exitCode: 7, signal: null, stdout: '', stderr: 'Connection refused' })
      : underlying(request);
  expect(await verifyBootstrapAccess(exec, options)).toMatchObject({
    status: 'failed',
    reason: 'read-failed',
    mayHaveChanged: false,
  });
});

it.each([
  ['1002\n', '1001 125\n', trusted, 'wrong-account'],
  ['1001\n', '1001\n', trusted, 'stale-session'],
  ['1001\n', '1001 125\n', '{"metadata":{"auth":"untrusted"}}', 'permission-denied'],
  ['1001\n', '1001 125\n', '{}', 'read-failed'],
])('does not claim access with incorrect evidence', async (uid, groups, reply, reason) => {
  const result = await verifyBootstrapAccess(session(uid, groups, reply), options);
  expect(result).toMatchObject({ status: 'failed', reason, mayHaveChanged: false });
});
