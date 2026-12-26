/** Fresh-host bootstrap must install once and preserve requested state on repeat. */
import { describe, expect, it, vi } from 'vitest';
import { bootstrapLxd } from '../../src/lxd/bootstrap.js';
import { createLocalExec, type Exec } from '../../src/exec.js';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const enabled = process.env.CONTAINER_PODS_BOOTSTRAP_FRESH === '1';
const local = createLocalExec();
const rootExec: Exec = (request) =>
  local({
    ...request,
    command: 'sudo',
    args: [
      '--',
      'env',
      `PATH=${process.env.PATH ?? '/usr/sbin:/usr/bin:/sbin:/bin'}`,
      request.command,
      ...(request.args ?? []),
    ],
  });

describe.skipIf(!enabled)('fresh-host bootstrap', () => {
  it.each([undefined, 60])(
    'forwards outer cancellation with host timeout %s',
    async (hostTimeoutSeconds) => {
      const channel = process.env.CONTAINER_PODS_BOOTSTRAP_CHANNEL;
      if (!channel) throw new Error('The snap channel must be supplied');
      const directory = await mkdtemp(join(tmpdir(), 'bootstrap-abort-'));
      const parent = join(directory, 'parent');
      const child = join(directory, 'child');
      const ready = join(directory, 'ready');
      const pidFile = join(directory, 'pid');
      const source = `#!/bin/sh\necho $$ > "${pidFile}"\ntrap 'echo yes > "${parent}"; exit 0' TERM\nsh -c 'trap "echo yes > ${child}; exit 0" TERM; echo yes > ${ready}; while :; do sleep 1; done' &\nwait\n`;
      await writeFile(join(directory, 'curl'), source, { mode: 0o755 });
      const exec: Exec = (request) =>
        local({
          ...request,
          command: 'sudo',
          args: [
            '--',
            'env',
            `PATH=${directory}:${process.env.PATH ?? '/usr/bin:/bin'}`,
            request.command,
            ...(request.args ?? []),
          ],
        });
      const controller = new AbortController();
      try {
        const pending = bootstrapLxd({
          rootExec: exec,
          snapd: { kind: 'require-present' },
          channel,
          preseed: 'storage_pools: [{name: pool, driver: dir}]',
          exclusiveInitialization: true,
          readyTimeoutSeconds: 300,
          lockWaitSeconds: 0,
          ...(hostTimeoutSeconds === undefined ? {} : { hostTimeoutSeconds }),
          signal: controller.signal,
        });
        await vi.waitFor(async () => {
          expect(await readFile(ready, 'utf8')).toContain('yes');
        });
        controller.abort();
        expect((await pending)[0]).toMatchObject({ reason: 'aborted' });
        await vi.waitFor(async () => {
          expect(await readFile(parent, 'utf8')).toContain('yes');
        });
        await vi.waitFor(async () => {
          expect(await readFile(child, 'utf8')).toContain('yes');
        });
      } finally {
        controller.abort();
        const pid = await readFile(pidFile, 'utf8').catch(() => '');
        if (/^\d+\s*$/.test(pid))
          await rootExec({ command: 'kill', args: ['-KILL', '--', `-${pid.trim()}`] });
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
  it('releases the production lock while a signalled command survives', async () => {
    const channel = process.env.CONTAINER_PODS_BOOTSTRAP_CHANNEL;
    if (!channel) throw new Error('The snap channel must be supplied');
    const directory = await mkdtemp(join(tmpdir(), 'bootstrap-stall-'));
    const marker = join(directory, 'pid');
    await writeFile(
      join(directory, 'curl'),
      `#!/bin/sh\necho $$ > '${marker}'\ntrap '' TERM\nwhile :; do sleep 1; done\n`,
      { mode: 0o755 },
    );
    const exec: Exec = (request) =>
      local({
        ...request,
        command: 'sudo',
        args: [
          '--',
          'env',
          `PATH=${directory}:${process.env.PATH ?? '/usr/bin:/bin'}`,
          request.command,
          ...(request.args ?? []),
        ],
      });
    try {
      const outcomes = await bootstrapLxd({
        rootExec: exec,
        snapd: { kind: 'require-present' },
        channel,
        preseed: 'storage_pools: [{name: pool, driver: dir}]',
        exclusiveInitialization: true,
        readyTimeoutSeconds: 300,
        lockWaitSeconds: 0,
        hostTimeoutSeconds: 1,
      });
      expect(outcomes[0]).toMatchObject({
        status: 'failed',
        reason: 'timed-out',
        mayHaveChanged: false,
      });
      const pid = (await readFile(marker, 'utf8')).trim();
      const alive = await rootExec({ command: 'kill', args: ['-0', pid] });
      expect(alive.exitCode).toBe(0);
      const unlocked = await rootExec({
        command: 'flock',
        args: ['--nonblock', '/run/container-pods-lxd-bootstrap.lock', 'true'],
      });
      expect(unlocked.exitCode).toBe(0);
    } finally {
      const pid = await readFile(marker, 'utf8').catch(() => '');
      if (/^\d+\s*$/.test(pid)) await rootExec({ command: 'kill', args: ['-KILL', pid.trim()] });
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([0, 0.1])(
    'reports a busy lock with wait %s without changing the host',
    async (lockWaitSeconds) => {
      const channel = process.env.CONTAINER_PODS_BOOTSTRAP_CHANNEL;
      if (!channel) throw new Error('The snap channel must be supplied');
      const holder = spawn(
        'sudo',
        [
          '--',
          'flock',
          '--exclusive',
          '/run/container-pods-lxd-bootstrap.lock',
          'sh',
          '-c',
          'echo locked; read line',
        ],
        { stdio: ['pipe', 'pipe', 'pipe'] },
      );
      const closed = once(holder, 'close');
      try {
        await new Promise<void>((resolve, reject) => {
          holder.stdout.once('data', (data: Buffer) => {
            if (data.toString().includes('locked')) resolve();
            else reject(new Error('Lock holder did not start'));
          });
          holder.once('error', reject);
          holder.once('close', () => {
            reject(new Error('Lock holder exited before acquiring the lock'));
          });
        });
        const outcomes = await bootstrapLxd({
          rootExec: (request) =>
            local({
              ...request,
              command: 'sudo',
              args: [
                '--',
                'env',
                'LC_NUMERIC=de_DE.UTF-8',
                `PATH=${process.env.PATH ?? '/usr/bin:/bin'}`,
                request.command,
                ...(request.args ?? []),
              ],
            }),
          snapd: { kind: 'require-present' },
          channel,
          preseed: 'storage_pools: [{name: pool, driver: dir}]',
          exclusiveInitialization: true,
          readyTimeoutSeconds: 300,
          lockWaitSeconds,
          hostTimeoutSeconds: 600,
        });
        expect(outcomes[0]).toMatchObject({
          status: 'failed',
          reason: 'lock-busy',
          mayHaveChanged: false,
        });
        expect(outcomes[1]).toMatchObject({ status: 'skipped', reason: 'blocked' });
      } finally {
        holder.stdin.end('\n');
        await closed;
      }
    },
  );

  it('installs on the selected channel and repeats without changing the pool or profile', async () => {
    const channel = process.env.CONTAINER_PODS_BOOTSTRAP_CHANNEL;
    if (!channel) throw new Error('The snap channel must be supplied');
    const expectedSeries = process.env.CONTAINER_PODS_LXD_EXPECTED_SERIES;
    if (!expectedSeries) throw new Error('The expected daemon series must be supplied');
    const options = {
      rootExec,
      snapd: { kind: 'require-present' } as const,
      channel,
      preseed: `storage_pools:\n  - name: bootstrap-pool\n    driver: dir\nprofiles:\n  - name: default\n    devices:\n      root:\n        type: disk\n        path: /\n        pool: bootstrap-pool\n`,
      exclusiveInitialization: true as const,
      readyTimeoutSeconds: 300,
      lockWaitSeconds: 600,
      hostTimeoutSeconds: 600,
    };
    const concurrent = await Promise.all([bootstrapLxd(options), bootstrapLxd(options)]);
    // Readiness reports the actual server version, so a channel promotion cannot silently
    // substitute a different series for the baseline under test.
    for (const outcomes of concurrent) {
      const ready = outcomes.find((outcome) => outcome.step === 'ready');
      const version =
        ready?.status === 'already-satisfied' && ready.evidence.kind === 'daemon'
          ? ready.evidence.version
          : undefined;
      expect(version?.split('.').slice(0, 2).join('.'), JSON.stringify(outcomes)).toBe(
        expectedSeries,
      );
    }
    for (const step of ['install', 'initialize'] as const) {
      expect(
        concurrent
          .map((outcomes) => outcomes.find((outcome) => outcome.step === step)?.status)
          .sort(),
        JSON.stringify(concurrent),
      ).toEqual(['already-satisfied', 'changed']);
    }
    for (const outcomes of concurrent) {
      expect(
        outcomes.map((outcome) => outcome.step),
        JSON.stringify(outcomes),
      ).toEqual(['snapd', 'install', 'ready', 'initialize', 'membership', 'verify-access']);
      expect(outcomes[1]?.status, JSON.stringify(outcomes)).toBe(outcomes[3]?.status);
      expect(outcomes[0]?.status, JSON.stringify(outcomes)).toBe('already-satisfied');
      expect(outcomes[2]?.status, JSON.stringify(outcomes)).toBe('already-satisfied');
      expect(outcomes[4]?.status, JSON.stringify(outcomes)).toBe('skipped');
      expect(outcomes[5]?.status, JSON.stringify(outcomes)).toBe('skipped');
    }
    const poolBefore = await rootExec({
      command: 'lxc',
      args: ['query', '/1.0/storage-pools/bootstrap-pool'],
    });
    const profileBefore = await rootExec({
      command: 'lxc',
      args: ['query', '/1.0/profiles/default?project=default'],
    });
    expect(poolBefore.exitCode).toBe(0);
    expect(profileBefore.exitCode).toBe(0);
    const second = await bootstrapLxd(options);
    expect(
      second.map((outcome) => outcome.status),
      JSON.stringify(second),
    ).toEqual([
      'already-satisfied',
      'already-satisfied',
      'already-satisfied',
      'already-satisfied',
      'skipped',
      'skipped',
    ]);
    const poolAfter = await rootExec({
      command: 'lxc',
      args: ['query', '/1.0/storage-pools/bootstrap-pool'],
    });
    const profileAfter = await rootExec({
      command: 'lxc',
      args: ['query', '/1.0/profiles/default?project=default'],
    });
    expect(JSON.parse(poolAfter.stdout)).toEqual(JSON.parse(poolBefore.stdout));
    expect(JSON.parse(profileAfter.stdout)).toEqual(JSON.parse(profileBefore.stdout));
    const conflicting = await bootstrapLxd({
      ...options,
      preseed: `storage_pools:\n  - name: bootstrap-pool\n    driver: dir\n    config:\n      user.note: different\nprofiles:\n  - name: default\n    devices:\n      root:\n        type: disk\n        path: /\n        pool: bootstrap-pool\n`,
    });
    expect(
      conflicting.find((outcome) => outcome.step === 'initialize'),
      JSON.stringify(conflicting),
    ).toMatchObject({
      status: 'conflict',
      reason: 'existing-state',
      mayHaveChanged: false,
    });
    const poolAfterConflict = await rootExec({
      command: 'lxc',
      args: ['query', '/1.0/storage-pools/bootstrap-pool'],
    });
    const profileAfterConflict = await rootExec({
      command: 'lxc',
      args: ['query', '/1.0/profiles/default?project=default'],
    });
    expect(poolAfterConflict.exitCode).toBe(0);
    expect(profileAfterConflict.exitCode).toBe(0);
    expect(JSON.parse(poolAfterConflict.stdout)).toEqual(JSON.parse(poolBefore.stdout));
    expect(JSON.parse(profileAfterConflict.stdout)).toEqual(JSON.parse(profileBefore.stdout));
  });

  it('adds an isolated local account and verifies access from a fresh session', async () => {
    const channel = process.env.CONTAINER_PODS_BOOTSTRAP_CHANNEL;
    if (!channel) throw new Error('The snap channel must be supplied');
    const account = 'bootstrap-test-user';
    const created = await rootExec({
      command: 'useradd',
      args: ['--no-create-home', '--', account],
    });
    expect(created.exitCode).toBe(0);
    try {
      const groupResult = await rootExec({
        command: 'stat',
        args: ['-c', '%G', '/var/snap/lxd/common/lxd/unix.socket'],
      });
      expect(groupResult.exitCode).toBe(0);
      const group = groupResult.stdout.trim();
      const accessExec: Exec = (request) =>
        local({
          ...request,
          command: 'sudo',
          args: ['-u', account, '--', request.command, ...(request.args ?? [])],
        });
      const options = {
        rootExec,
        snapd: { kind: 'require-present' } as const,
        channel,
        preseed: `storage_pools:\n  - name: bootstrap-pool\n    driver: dir\nprofiles:\n  - name: default\n    devices:\n      root:\n        type: disk\n        path: /\n        pool: bootstrap-pool\n`,
        exclusiveInitialization: true as const,
        readyTimeoutSeconds: 300,
        lockWaitSeconds: 600,
        hostTimeoutSeconds: 600,
        membership: { account, group },
        accessExec,
      };
      const outcomes = await bootstrapLxd(options);
      expect(
        outcomes.find((outcome) => outcome.step === 'membership'),
        JSON.stringify(outcomes),
      ).toMatchObject({
        status: 'changed',
      });
      expect(
        outcomes.find((outcome) => outcome.step === 'verify-access'),
        JSON.stringify(outcomes),
      ).toMatchObject({
        status: 'already-satisfied',
      });
      const repeat = await bootstrapLxd(options);
      expect(
        repeat.map((outcome) => outcome.status),
        JSON.stringify(repeat),
      ).toEqual(Array.from({ length: 6 }, () => 'already-satisfied'));
    } finally {
      const removed = await rootExec({ command: 'userdel', args: ['--', account] });
      expect(removed.exitCode).toBe(0);
    }
  });
});
