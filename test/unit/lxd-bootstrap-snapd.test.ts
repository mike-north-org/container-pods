/** Snapd installation requires positive package absence and read-back. */
import { expect, it } from 'vitest';
import type { Exec, ExecRequest } from '../../src/exec.js';
import { ensureBootstrapSnapd } from '../../src/lxd/bootstrap-snapd.js';
import { BootstrapDeadlineBeforeDispatch } from '../../src/lxd/bootstrap-deadline.js';

it.each([false, true])(
  'accounts for prior apt writes when install is refused (update=%s)',
  async (update) => {
    const exec: Exec = (request) => {
      if (request.command === 'apt-get' && request.args?.includes('install'))
        throw new BootstrapDeadlineBeforeDispatch();
      return Promise.resolve({
        exitCode: request.command === 'curl' ? 1 : 0,
        signal: null,
        stderr: '',
        stdout: request.command === 'dpkg-query' ? 'other\tinstall ok installed\n' : '',
      });
    };
    expect(
      await ensureBootstrapSnapd(exec, { kind: 'apt', updatePackageIndex: update }),
    ).toMatchObject({
      status: update ? 'unverified' : 'failed',
      mayHaveChanged: update,
    });
  },
);

it('retains possible changes when the deadline refuses read-back after apt install', async () => {
  let curlCalls = 0;
  const exec: Exec = (request) => {
    if (request.command === 'curl' && ++curlCalls === 2)
      throw new BootstrapDeadlineBeforeDispatch();
    return Promise.resolve({
      exitCode: request.command === 'curl' ? 1 : 0,
      signal: null,
      stdout: request.command === 'dpkg-query' ? 'other\tinstall ok installed\n' : '',
      stderr: '',
    });
  };
  expect(
    await ensureBootstrapSnapd(exec, { kind: 'apt', updatePackageIndex: false }),
  ).toMatchObject({
    status: 'unverified',
    mayHaveChanged: true,
  });
});

function host(
  installed: boolean,
  working: boolean,
  status = installed ? 'snapd\tinstall ok installed' : 'other\tinstall ok installed',
): { exec: Exec; calls: ExecRequest[] } {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    if (request.command === 'curl')
      return Promise.resolve({
        exitCode: working ? 0 : 1,
        signal: null,
        stdout: working ? '{"type":"sync","status-code":200,"result":{"version":"2.65"}}' : '',
        stderr: '',
      });
    if (request.command === 'dpkg-query')
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: `${status}\n`,
        stderr: '',
      });
    if (request.command === 'apt-get' && request.args?.includes('install')) {
      working = true;
    }
    return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
  };
  return { exec, calls };
}

it('installs only after an explicit absent package listing, then verifies snapd', async () => {
  const fake = host(false, false);
  const result = await ensureBootstrapSnapd(fake.exec, { kind: 'apt', updatePackageIndex: true });
  expect(result).toMatchObject({ status: 'changed', evidence: { kind: 'snapd', version: '2.65' } });
  expect(fake.calls.filter((call) => call.command === 'apt-get').map((call) => call.args)).toEqual([
    ['update'],
    ['install', '-y', 'snapd'],
  ]);
});

it.each(['deinstall ok config-files', 'purge ok not-installed'])(
  'installs snapd when dpkg reports %s',
  async (status) => {
    const fake = host(false, false, `snapd:amd64\t${status}`);
    expect(
      await ensureBootstrapSnapd(fake.exec, { kind: 'apt', updatePackageIndex: false }),
    ).toMatchObject({ status: 'changed', evidence: { kind: 'snapd', version: '2.65' } });
    expect(
      fake.calls.filter((call) => call.command === 'apt-get').map((call) => call.args),
    ).toEqual([['install', '-y', 'snapd']]);
  },
);

it.each(['install ok unpacked', 'deinstall reinstreq config-files', 'unknown status values'])(
  'refuses snapd installation when dpkg reports %s',
  async (status) => {
    const fake = host(false, false, `snapd\t${status}`);
    expect(
      await ensureBootstrapSnapd(fake.exec, { kind: 'apt', updatePackageIndex: false }),
    ).toMatchObject({ status: 'failed', reason: 'read-failed', mayHaveChanged: false });
    expect(fake.calls.some((call) => call.command === 'apt-get')).toBe(false);
  },
);

it('does not reinstall an installed but unusable daemon', async () => {
  const fake = host(true, false);
  expect(
    await ensureBootstrapSnapd(fake.exec, { kind: 'apt', updatePackageIndex: true }),
  ).toMatchObject({ status: 'failed', reason: 'read-failed', mayHaveChanged: false });
  expect(fake.calls.some((call) => call.command === 'apt-get')).toBe(false);
});

it('observes working snapd without package changes', async () => {
  const fake = host(true, true);
  expect(await ensureBootstrapSnapd(fake.exec, { kind: 'require-present' })).toMatchObject({
    status: 'already-satisfied',
    evidence: { version: '2.65' },
  });
  expect(fake.calls).toHaveLength(1);
});

it('does not accept a successful snap client response when snapd is unreachable', async () => {
  const exec: Exec = (request) =>
    Promise.resolve({
      exitCode: request.command === 'snap' ? 0 : 7,
      signal: null,
      stdout: request.command === 'snap' ? 'snap 2.65\nsnapd 2.65\n' : '',
      stderr: '',
    });
  expect(await ensureBootstrapSnapd(exec, { kind: 'require-present' })).toMatchObject({
    status: 'failed',
    reason: 'read-failed',
    mayHaveChanged: false,
  });
});

it('refuses an incomplete package listing before writing', async () => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    return Promise.resolve({
      exitCode: request.command === 'curl' ? 1 : 0,
      signal: null,
      stdout: request.command === 'dpkg-query' ? 'other\tinstall ok installed' : '',
      stderr: '',
    });
  };
  expect(
    await ensureBootstrapSnapd(exec, { kind: 'apt', updatePackageIndex: false }),
  ).toMatchObject({ status: 'failed', reason: 'read-failed', mayHaveChanged: false });
  expect(calls.some((call) => call.command === 'apt-get')).toBe(false);
});

it('reports lost package installation acknowledgement without retrying', async () => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    if (request.command === 'apt-get') throw new Error('response lost');
    return Promise.resolve({
      exitCode: request.command === 'curl' ? 1 : 0,
      signal: null,
      stdout: request.command === 'dpkg-query' ? 'other\tinstall ok installed\n' : '',
      stderr: '',
    });
  };
  expect(
    await ensureBootstrapSnapd(exec, { kind: 'apt', updatePackageIndex: false }),
  ).toMatchObject({ status: 'unverified', reason: 'write-failed', mayHaveChanged: true });
  expect(calls.filter((call) => call.command === 'apt-get')).toHaveLength(1);
});
