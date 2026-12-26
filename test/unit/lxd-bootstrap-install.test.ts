/** A channel conflict or uncertain install must not trigger an automatic switch or retry. */
import { expect, it } from 'vitest';
import type { Exec, ExecRequest } from '../../src/exec.js';
import { ensureBootstrapInstall } from '../../src/lxd/bootstrap-install.js';
import { BootstrapDeadlineBeforeDispatch } from '../../src/lxd/bootstrap-deadline.js';

const inventory = (channel?: string): string =>
  JSON.stringify({
    type: 'sync',
    'status-code': 200,
    result: channel ? [{ name: 'lxd', revision: '123', 'tracking-channel': channel }] : [],
  });

it('retains uncertainty when the deadline refuses snap read-back', async () => {
  let written = false;
  const exec: Exec = (request) => {
    if (request.command === 'curl' && written) throw new BootstrapDeadlineBeforeDispatch();
    if (request.command === 'snap') written = true;
    return Promise.resolve({ exitCode: 0, signal: null, stdout: inventory(), stderr: '' });
  };
  expect(await ensureBootstrapInstall(exec, '5.21/stable')).toMatchObject({
    status: 'unverified',
    mayHaveChanged: true,
  });
});

function host(channel: string | undefined, lost = false): { exec: Exec; calls: ExecRequest[] } {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    if (request.command === 'snap' && request.args?.[0] === 'install') {
      channel = '5.21/stable';
      if (lost) throw new Error('response lost');
    }
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: inventory(channel),
      stderr: '',
    });
  };
  return { exec, calls };
}

it('installs an absent snap then reads back channel and revision', async () => {
  const fake = host(undefined);
  expect(await ensureBootstrapInstall(fake.exec, '5.21/stable')).toMatchObject({
    status: 'changed',
    evidence: { channel: '5.21/stable', revision: '123' },
  });
  expect(fake.calls.filter((call) => call.command === 'snap')).toHaveLength(1);
});

it('reports a different tracking channel without writing', async () => {
  const fake = host('latest/stable');
  expect(await ensureBootstrapInstall(fake.exec, '5.21/stable')).toMatchObject({
    status: 'conflict',
    reason: 'wrong-channel',
    mayHaveChanged: false,
  });
  expect(fake.calls.some((call) => call.command === 'snap')).toBe(false);
});

it('reports a lost install response as uncertain without retrying', async () => {
  const fake = host(undefined, true);
  expect(await ensureBootstrapInstall(fake.exec, '5.21/stable')).toMatchObject({
    status: 'unverified',
    reason: 'write-failed',
    mayHaveChanged: true,
  });
  expect(fake.calls.filter((call) => call.command === 'snap')).toHaveLength(1);
});

it('reports a different channel on read-back as unverified', async () => {
  let lists = 0;
  const exec: Exec = () => {
    const channel = ++lists > 2 ? 'latest/stable' : undefined;
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: inventory(channel),
      stderr: '',
    });
  };
  expect(await ensureBootstrapInstall(exec, '5.21/stable')).toMatchObject({
    status: 'unverified',
    reason: 'readback-mismatch',
    mayHaveChanged: true,
  });
});

it('reports failed inventory read-back after an acknowledged install', async () => {
  let calls = 0;
  const exec: Exec = () => {
    calls++;
    if (calls === 3) throw new Error('unavailable');
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: inventory(),
      stderr: '',
    });
  };
  expect(await ensureBootstrapInstall(exec, '5.21/stable')).toMatchObject({
    status: 'unverified',
    reason: 'read-failed',
    mayHaveChanged: true,
  });
});
