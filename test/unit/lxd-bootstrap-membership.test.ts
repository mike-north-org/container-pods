/** Membership changes require the actual socket group and read-back. */
import { expect, it } from 'vitest';
import type { Exec, ExecRequest } from '../../src/exec.js';
import { ensureBootstrapMembership } from '../../src/lxd/bootstrap-membership.js';
import { BootstrapDeadlineBeforeDispatch } from '../../src/lxd/bootstrap-deadline.js';

function host(
  socketGid = '125',
  already = false,
  lost = false,
  shadowed = false,
  socketType = 'c1ff',
): { exec: Exec; calls: ExecRequest[] } {
  const calls: ExecRequest[] = [];
  let member = already;
  const exec: Exec = (request) => {
    calls.push(request);
    let stdout = '';
    if (request.command === 'getent')
      stdout = request.args?.includes('passwd')
        ? 'worker:x:1001:1001::/home/worker:/bin/sh\n'
        : 'lxd:x:125:\n';
    if (request.command === 'getent' && !request.args?.includes('-s') && shadowed)
      stdout = 'worker:x:2001:2001::/home/worker:/bin/sh\n';
    if (request.command === 'stat') stdout = `${socketType}:${socketGid}\n`;
    if (request.command === 'id') stdout = member ? '1001 125\n' : '1001\n';
    if (request.command === 'usermod') {
      member = true;
      if (lost) throw new Error('lost');
    }
    return Promise.resolve({ exitCode: 0, signal: null, stdout, stderr: '' });
  };
  return { exec, calls };
}
const membership = { account: 'worker', group: 'lxd' };

it('retains uncertainty when the deadline refuses read-back after usermod', async () => {
  const fake = host();
  let written = false;
  const exec: Exec = (request) => {
    if (request.command === 'id' && written) throw new BootstrapDeadlineBeforeDispatch();
    if (request.command === 'usermod') written = true;
    return fake.exec(request);
  };
  expect((await ensureBootstrapMembership(exec, membership)).outcome).toMatchObject({
    status: 'unverified',
    mayHaveChanged: true,
  });
});

it('refuses an account shadowed by another identity', async () => {
  const fake = host('125', false, false, true);
  expect((await ensureBootstrapMembership(fake.exec, membership)).outcome).toMatchObject({
    status: 'conflict',
    reason: 'wrong-account',
    mayHaveChanged: false,
  });
  expect(fake.calls.some((request) => request.command === 'usermod')).toBe(false);
});

it('refuses a non-socket at the expected path before changing membership', async () => {
  const fake = host('125', false, false, false, '81a4');
  expect((await ensureBootstrapMembership(fake.exec, membership)).outcome).toMatchObject({
    status: 'failed',
    reason: 'read-failed',
    mayHaveChanged: false,
  });
  expect(fake.calls.some((request) => request.command === 'usermod')).toBe(false);
});

it('appends only the requested membership and verifies it', async () => {
  const fake = host();
  const result = await ensureBootstrapMembership(fake.exec, membership);
  expect(result.outcome).toMatchObject({
    status: 'changed',
    evidence: { kind: 'membership', ...membership },
  });
  expect(fake.calls.filter((request) => request.command === 'usermod')).toHaveLength(1);
  expect(result.identity).toEqual({ ...membership, uid: '1001', gid: '125' });
});

it('does not write when membership already exists', async () => {
  const fake = host('125', true);
  expect((await ensureBootstrapMembership(fake.exec, membership)).outcome.status).toBe(
    'already-satisfied',
  );
  expect(fake.calls.some((request) => request.command === 'usermod')).toBe(false);
});

it('refuses a different socket group without writing', async () => {
  const fake = host('126');
  expect((await ensureBootstrapMembership(fake.exec, membership)).outcome).toMatchObject({
    status: 'conflict',
    reason: 'wrong-group',
    mayHaveChanged: false,
  });
  expect(fake.calls.some((request) => request.command === 'usermod')).toBe(false);
});

it('reports uncertain effects after a lost write response', async () => {
  const fake = host('125', false, true);
  expect((await ensureBootstrapMembership(fake.exec, membership)).outcome).toMatchObject({
    status: 'unverified',
    reason: 'write-failed',
    mayHaveChanged: true,
  });
});
