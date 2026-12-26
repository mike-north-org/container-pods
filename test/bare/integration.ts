/** Verify node filesystem boundaries and process settings against the node interpreter. */
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  access,
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BareDriver, BareDriverOptions } from '../../src/bare-driver.js';
import { BareLockError, BareSettingError } from '../../src/bare/error.js';
import { createLocalExec } from '../../src/exec.js';
import { resolveCreation } from '../../src/creation-resolution.js';
import { PodReplacedError } from '../../src/pod-driver.js';
import { parseApplyRequest } from '../../src/settings.js';
import { bareTestPython } from '../support/bare-python.js';
import { injectBareSource } from '../support/bare-injection.js';

/** Explicitly advance a test only when its peer reaches a known operation. */
function barrier() {
  let release!: () => void;
  const reached = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { reached, release };
}

/** Build a literal ustar header so fixture paths bypass the tar writer's normalization. */
function tarEntry(
  name: string | Buffer,
  type: '0' | '1' | '2' | '5' | '6' | 'x',
  link: string | Buffer = '',
  data = 'X',
): Buffer {
  const hasData = type === '0' || type === 'x';
  const entry = Buffer.alloc(hasData ? 1024 : 512);
  Buffer.from(name).copy(entry);
  entry.write(type === '5' ? '0000755\0' : '0000644\0', 100);
  entry.write('0000000\0', 108);
  entry.write('0000000\0', 116);
  entry.write((hasData ? Buffer.byteLength(data) : 0).toString(8).padStart(11, '0') + '\0', 124);
  entry.write('00000000000\0', 136);
  entry.fill(32, 148, 156);
  entry.write(type, 156);
  Buffer.from(link).copy(entry, 157);
  entry.write('ustar\x0000', 257);
  const checksum = entry.subarray(0, 512).reduce((total, byte) => total + byte, 0);
  entry.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148);
  if (hasData) entry.write(data, 512);
  return entry;
}

/** Run host-specific integration cases with the same image and root layout. */
export function runBareIntegration(
  platform: 'darwin' | 'linux',
  create: (options: BareDriverOptions) => BareDriver,
): void {
  describe.skipIf(process.platform !== platform)('bare host behavior', () => {
    const exec = createLocalExec();
    let python: string;
    let directory: string;
    let root: string;
    let image: string;
    let driver: BareDriver;

    beforeEach(async () => {
      python = bareTestPython();
      directory = await mkdtemp(join(tmpdir(), 'bare host\n'));
      root = join(directory, 'pods');
      image = join(directory, 'image');
      await mkdir(root);
      await mkdir(image);
      driver = create({ exec, python, root, startFence: () => true });
    });

    afterEach(async () => {
      await rm(directory, { recursive: true, force: true });
    });

    it('resolves a creation interrupted after publication', async () => {
      const interrupted = create({
        python,
        root,
        startFence: () => true,
        exec: (request) =>
          exec(
            request.args?.[5] === 'create'
              ? injectBareSource(
                  request,
                  '            publish_pod(payload)',
                  '            publish_pod(payload)\n            os.kill(os.getpid(), 9)',
                )
              : request,
          ),
      });
      await expect(
        interrupted.create(image, 'work', { metadata: { 'user.token': 'mine' } }),
      ).rejects.toMatchObject({ outcome: 'indeterminate' });
      const resolved = await resolveCreation(driver, 'work', 'user.token', 'mine');
      expect(resolved.status).toBe('matching');
      if (resolved.status !== 'matching') throw new Error('Missing matching pod');
      expect(resolved.instanceId).toBeTruthy();
      expect(await resolveCreation(driver, 'work', 'user.token', 'other')).toEqual({
        status: 'different',
        instanceId: resolved.instanceId,
      });
    });

    it('resolves absence when creation dies before publication', async () => {
      const interrupted = create({
        python,
        root,
        startFence: () => true,
        exec: (request) =>
          exec(
            request.args?.[5] === 'create'
              ? injectBareSource(
                  request,
                  '            publish_pod(payload)',
                  '            os.kill(os.getpid(), 9)\n            publish_pod(payload)',
                )
              : request,
          ),
      });
      await expect(
        interrupted.create(image, 'work', { metadata: { token: 'mine' } }),
      ).rejects.toMatchObject({ outcome: 'indeterminate' });
      expect(await resolveCreation(driver, 'work', 'token', 'mine')).toEqual({ status: 'absent' });
    });

    it('refuses ordinary removal when process inspection is unavailable', async () => {
      await driver.create(image, 'work');
      const unavailable = create({
        python,
        root,
        startFence: () => true,
        exec: (request) =>
          exec(
            injectBareSource(
              request,
              'def observe_drain(state, workspace=None):',
              "def observe_drain(state, workspace=None):\n    return {'status': 'undetermined', 'reason': 'inspection unavailable'}\n\ndef unused_observe_drain(state, workspace=None):",
            ),
          ),
      });
      await expect(unavailable.remove('work')).rejects.toMatchObject({
        name: 'BareDrainRefusedError',
        reason: 'unknown',
        outcome: 'not-applied',
      });
      expect(await driver.get('work')).toBeDefined();
      await unavailable.forceRemove('work');
      expect(await driver.get('work')).toBeUndefined();
    });

    it('reports an incomplete scan even when a recorded process is live', async () => {
      await driver.create(image, 'work');
      const unavailable = create({
        python,
        root,
        startFence: () => true,
        exec: (request) =>
          exec(
            injectBareSource(
              request,
              '        recorded = recorded_processes(state)',
              '        recorded = {123}\n        linux_workspace_processes = lambda workspace: None\n        macos_workspace_processes = lambda workspace: None',
            ),
          ),
      });
      expect((await unavailable.get('work'))?.drain).toMatchObject({ status: 'undetermined' });
      await expect(unavailable.remove('work')).rejects.toMatchObject({
        name: 'BareDrainRefusedError',
        reason: 'unknown',
        outcome: 'not-applied',
      });
      await unavailable.forceRemove('work');
    });

    it('reports a specific inspection failure without tool output', async () => {
      await driver.create(image, 'work');
      const unavailable = create({
        python,
        root,
        startFence: () => true,
        exec: (request) =>
          exec(
            injectBareSource(
              request,
              '        recorded = recorded_processes(state)',
              '        raise ValueError("Cannot inspect /proc/42/task/43/cwd: errno 13")',
            ),
          ),
      });
      expect((await unavailable.get('work'))?.drain).toMatchObject({
        status: 'undetermined',
        reason: 'Cannot inspect /proc/42/task/43/cwd: errno 13',
      });
      await unavailable.forceRemove('work');
    });

    it('recovers a workspace after interruption immediately following quarantine', async () => {
      await driver.create(image, 'work');
      const interrupted = create({
        python,
        root,
        startFence: () => true,
        exec: (request) =>
          exec(
            request.args?.[5] === 'remove'
              ? injectBareSource(
                  request,
                  '            os.rename(workspace, quarantine)',
                  '            os.rename(workspace, quarantine)\n            os._exit(9)',
                )
              : request,
          ),
      });
      await expect(interrupted.remove('work')).rejects.toBeDefined();
      await rm(join(root, '.container-pods-work.lock'));
      expect((await driver.get('work'))?.status).toBe('stopped');
      await driver.forceRemove('work');
    });

    it('recovers a journal written before the workspace rename', async () => {
      await driver.create(image, 'work');
      const interrupted = create({
        python,
        root,
        startFence: () => true,
        exec: (request) =>
          exec(
            request.args?.[5] === 'remove'
              ? injectBareSource(
                  request,
                  '            os.rename(workspace, quarantine)',
                  '            os._exit(9)',
                )
              : request,
          ),
      });
      await expect(interrupted.remove('work')).rejects.toBeDefined();
      await rm(join(root, '.container-pods-work.lock'));
      expect((await driver.get('work'))?.status).toBe('stopped');
      await driver.forceRemove('work');
    });

    it('keeps the workspace usable when initial journal creation is interrupted', async () => {
      await driver.create(image, 'work');
      const interrupted = create({
        python,
        root,
        startFence: () => true,
        exec: (request) =>
          exec(
            request.args?.[5] === 'remove'
              ? injectBareSource(
                  request,
                  '            write_exclusive(initial_marker, json.dumps',
                  '            os.open(initial_marker, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)\n            os._exit(9)\n            write_exclusive(initial_marker, json.dumps',
                )
              : request,
          ),
      });
      await expect(interrupted.remove('work')).rejects.toBeDefined();
      await rm(join(root, '.container-pods-work.lock'));
      expect((await driver.get('work'))?.status).toBe('stopped');
      await driver.forceRemove('work');
    });

    it('closes the workspace path before observing drainage', async () => {
      await driver.create(image, 'work');
      const checked = create({
        python,
        root,
        startFence: () => true,
        exec: (request) =>
          exec(
            request.args?.[5] === 'remove'
              ? injectBareSource(
                  request,
                  '            observed = observe_drain(state, quarantine)',
                  '            assert not os.path.exists(workspace)\n            assert os.path.isdir(quarantine)\n            observed = observe_drain(state, quarantine)',
                )
              : request,
          ),
      });
      await checked.remove('work');
      expect(await driver.get('work')).toBeUndefined();
    });

    it('finishes an interrupted removal after the deletion decision', async () => {
      await driver.create(image, 'work');
      const interrupted = create({
        python,
        root,
        startFence: () => true,
        exec: (request) =>
          exec(
            request.args?.[5] === 'remove'
              ? injectBareSource(
                  request,
                  '            os.replace(next_marker, marker)',
                  '            os.replace(next_marker, marker)\n            os._exit(9)',
                )
              : request,
          ),
      });
      await expect(interrupted.remove('work')).rejects.toBeDefined();
      await rm(join(root, '.container-pods-work.lock'));
      expect(await driver.get('work')).toBeUndefined();
    });

    it('force removes a pending quarantine when recovery cannot scan', async () => {
      await driver.create(image, 'work');
      const id = (await driver.get('work'))?.instanceId;
      if (!id) throw new Error('Missing identity');
      const interrupted = create({
        python,
        root,
        startFence: () => true,
        exec: (request) =>
          exec(
            request.args?.[5] === 'remove'
              ? injectBareSource(
                  request,
                  '            os.replace(next_marker, marker)',
                  '            os.replace(next_marker, marker)\n            os._exit(9)',
                )
              : request,
          ),
      });
      await expect(interrupted.remove('work')).rejects.toBeDefined();
      await rm(join(root, '.container-pods-work.lock'));
      const unavailable = create({
        python,
        root,
        startFence: () => true,
        exec: (request) =>
          exec(
            injectBareSource(
              request,
              'def observe_drain(state, workspace=None):',
              "def observe_drain(state, workspace=None):\n    return {'status': 'undetermined', 'reason': 'injected'}\n\ndef unused_observe_drain(state, workspace=None):",
            ),
          ),
      });
      await expect(unavailable.get('work')).rejects.toBeDefined();
      await expect(
        unavailable.forceRemove('work', { expectedInstanceId: 'different' }),
      ).rejects.toBeInstanceOf(PodReplacedError);
      await unavailable.forceRemove('work', { expectedInstanceId: id });
      expect(await driver.get('work')).toBeUndefined();
    });

    it('does not discard a retirement receipt when the expected incarnation cannot be verified', async () => {
      await driver.create(image, 'work');
      const id = (await driver.get('work'))?.instanceId;
      if (!id) throw new Error('Missing identity');
      const interrupted = create({
        python,
        root,
        startFence: () => true,
        exec: (request) =>
          exec(
            request.args?.[5] === 'remove'
              ? injectBareSource(
                  request,
                  '    os.unlink(receipt)\n\ndef report_control_error',
                  '    os._exit(9)\n    os.unlink(receipt)\n\ndef report_control_error',
                )
              : request,
          ),
      });
      await expect(interrupted.remove('work')).rejects.toBeDefined();
      await rm(join(root, '.container-pods-work.lock'));
      const receipt = (await readdir(root)).find(
        (item) => item.startsWith('.container-pods-work.retired-') && item.endsWith('.receipt'),
      );
      if (!receipt) throw new Error('Missing retirement receipt');
      // A receipt written without an incarnation cannot satisfy the caller's fence.
      const saved = JSON.parse(await readFile(join(root, receipt), 'utf8')) as unknown[];
      await writeFile(join(root, receipt), JSON.stringify(saved.slice(0, 2)));
      await expect(driver.forceRemove('work', { expectedInstanceId: id })).rejects.toBeDefined();
      await access(join(root, receipt));
    });

    it('refuses force recovery through a symlinked pod slot', async () => {
      await driver.create(image, 'work');
      const interrupted = create({
        python,
        root,
        startFence: () => true,
        exec: (request) =>
          exec(
            request.args?.[5] === 'remove'
              ? injectBareSource(
                  request,
                  '            os.replace(next_marker, marker)',
                  '            os.replace(next_marker, marker)\n            os._exit(9)',
                )
              : request,
          ),
      });
      await expect(interrupted.remove('work')).rejects.toBeDefined();
      await rm(join(root, '.container-pods-work.lock'));
      await symlink('work', join(root, 'alias'));
      await expect(driver.forceRemove('alias')).rejects.toBeDefined();
      await access(join(root, 'work', '.remove-journal'));
      await rm(join(root, 'alias'));
      await driver.forceRemove('work');
    });

    it.skipIf(platform !== 'darwin')(
      'refuses force recovery through a differently cased name',
      async () => {
        await driver.create(image, 'work');
        const interrupted = create({
          python,
          root,
          startFence: () => true,
          exec: (request) =>
            exec(
              request.args?.[5] === 'remove'
                ? injectBareSource(
                    request,
                    '            os.replace(next_marker, marker)',
                    '            os.replace(next_marker, marker)\n            os._exit(9)',
                  )
                : request,
            ),
        });
        await expect(interrupted.remove('work')).rejects.toBeDefined();
        await rm(join(root, '.container-pods-work.lock'));
        await expect(driver.forceRemove('WORK')).rejects.toBeDefined();
        await access(join(root, 'work', '.remove-journal'));
        await driver.forceRemove('work');
      },
    );

    it('recovers a retired slot after its internal journal is deleted', async () => {
      await driver.create(image, 'work');
      const interrupted = create({
        python,
        root,
        startFence: () => true,
        exec: (request) =>
          exec(
            request.args?.[5] === 'remove'
              ? injectBareSource(
                  request,
                  '    erase(retired)\n    os.unlink(receipt)',
                  '    os.unlink(os.path.join(retired, ".remove-journal"))\n    os._exit(9)\n    erase(retired)\n    os.unlink(receipt)',
                )
              : request,
          ),
      });
      await expect(interrupted.remove('work')).rejects.toBeDefined();
      await rm(join(root, '.container-pods-work.lock'));
      expect(await driver.get('work')).toBeUndefined();
      await driver.create(image, 'work');
      await driver.forceRemove('work');
    });

    it('does not resume retired deletion under a newly entered process', async () => {
      await driver.create(image, 'work');
      const id = (await driver.get('work'))?.instanceId;
      if (!id) throw new Error('Missing identity');
      const interrupted = create({
        python,
        root,
        startFence: () => true,
        exec: (request) =>
          exec(
            request.args?.[5] === 'remove'
              ? injectBareSource(
                  request,
                  "    erase(os.path.join(retired, '.quarantine-' + token))\n    erase(retired)\n    os.unlink(receipt)",
                  "    os._exit(9)\n    erase(os.path.join(retired, '.quarantine-' + token))\n    erase(retired)\n    os.unlink(receipt)",
                )
              : request,
          ),
      });
      await expect(interrupted.remove('work')).rejects.toBeDefined();
      await rm(join(root, '.container-pods-work.lock'));
      const retired = (await readdir(root)).find(
        (item) => item.startsWith('.container-pods-work.retired-') && !item.includes('.receipt'),
      );
      if (!retired) throw new Error('Missing retired slot');
      const slot = join(root, retired);
      const workspace = (await readdir(slot)).find((item) => item.startsWith('.quarantine-'));
      if (!workspace) throw new Error('Missing quarantine');
      const child = spawn(
        python,
        ['-c', 'import time; print("ready",flush=True); time.sleep(30)'],
        { cwd: join(slot, workspace), stdio: ['ignore', 'pipe', 'pipe'] },
      );
      try {
        await once(child.stdout, 'data');
        await expect(driver.get('work')).rejects.toBeDefined();
        await access(join(slot, workspace));
        await expect(
          driver.forceRemove('work', { expectedInstanceId: 'different' }),
        ).rejects.toBeInstanceOf(PodReplacedError);
        await access(join(slot, workspace));
        await driver.forceRemove('work', { expectedInstanceId: id });
      } finally {
        child.kill();
        await once(child, 'exit');
      }
      expect(await driver.get('work')).toBeUndefined();
    });

    it('recovers when retirement receipt publication is interrupted', async () => {
      await driver.create(image, 'work');
      const interrupted = create({
        python,
        root,
        startFence: () => true,
        exec: (request) =>
          exec(
            request.args?.[5] === 'remove'
              ? injectBareSource(
                  request,
                  '    os.rename(temporary, receipt)',
                  '    os._exit(9)\n    os.rename(temporary, receipt)',
                )
              : request,
          ),
      });
      await expect(interrupted.remove('work')).rejects.toBeDefined();
      await rm(join(root, '.container-pods-work.lock'));
      expect(await driver.get('work')).toBeUndefined();
    });

    it('reports the quarantine path when restoration fails', async () => {
      await driver.create(image, 'work');
      const injected = create({
        python,
        root,
        startFence: () => true,
        exec: (request) =>
          exec(
            injectBareSource(
              request.args?.[5] === 'remove'
                ? injectBareSource(
                    request,
                    '                os.rename(quarantine, workspace)',
                    '                raise OSError("injected restore failure")',
                  )
                : request,
              'def observe_drain(state, workspace=None):',
              "def observe_drain(state, workspace=None):\n    return {'status': 'undetermined', 'reason': 'injected'}\n\ndef unused_observe_drain(state, workspace=None):",
            ),
          ),
      });
      const failure: unknown = await injected.remove('work').catch((error: unknown) => error);
      expect(failure).toMatchObject({ name: 'BareQuarantineError', outcome: 'indeterminate' });
      if (!(failure instanceof Error) || !('path' in failure) || typeof failure.path !== 'string')
        throw new Error('Missing quarantine path');
      expect(failure.path.startsWith(join(root, 'work', '.quarantine-'))).toBe(true);
      await access(failure.path);
      expect((await driver.get('work'))?.status).toBe('stopped');
      await driver.forceRemove('work');
    });

    it('does not attribute a reused PID with a different start time', async () => {
      await driver.create(image, 'work');
      const statePath = join(root, 'work', 'state.json');
      const state = JSON.parse(await readFile(statePath, 'utf8')) as Record<string, unknown>;
      state.processes = [{ pid: process.pid, pgid: process.pid, start: 'different incarnation' }];
      await writeFile(statePath, JSON.stringify(state));
      const observation = (await driver.get('work'))?.drain;
      expect(observation).toMatchObject({ status: 'drained', scope: 'current-user' });
      if (observation?.status !== 'drained') throw new Error('Missing drained observation');
      expect(Number.isSafeInteger(observation.uninspectable)).toBe(true);
      expect(observation.uninspectable).toBeGreaterThanOrEqual(0);
      await driver.remove('work');
    });

    it.skipIf(platform !== 'darwin')(
      'still attributes a live recorded process after the time zone changes',
      async () => {
        await driver.create(image, 'work');
        const fixed = { PATH: '/usr/bin:/bin', LC_ALL: 'C', TZ: 'UTC' };
        const start = (
          await exec({
            command: '/bin/ps',
            args: ['-o', 'lstart=', '-p', String(process.pid)],
            env: fixed,
          })
        ).stdout.trim();
        if (!start) throw new Error('Missing start time');
        const statePath = join(root, 'work', 'state.json');
        const state = JSON.parse(await readFile(statePath, 'utf8')) as Record<string, unknown>;
        state.processes = [{ pid: process.pid, pgid: process.pid, start }];
        await writeFile(statePath, JSON.stringify(state));
        // Every helper call now runs as if the host had moved to another zone.
        const moved = create({
          python,
          root,
          startFence: () => true,
          exec: (request) => exec({ ...request, env: { ...request.env, TZ: 'Asia/Tokyo' } }),
        });
        expect((await moved.get('work'))?.drain).toMatchObject({ status: 'not-drained' });
        await driver.forceRemove('work');
      },
    );

    it('does not let a foreign process holding a reused PID block removal', async () => {
      await driver.create(image, 'work');
      const statePath = join(root, 'work', 'state.json');
      const saved = JSON.parse(await readFile(statePath, 'utf8')) as Record<string, unknown>;
      const record = async (start: string) => {
        saved.processes = [{ pid: 1, pgid: 1, start }];
        await writeFile(statePath, JSON.stringify(saved));
      };
      const observed =
        platform === 'linux'
          ? (await readFile('/proc/1/stat', 'utf8')).replace(/^.*\) /s, '').split(' ')[19]
          : (
              await exec({
                command: '/bin/ps',
                args: ['-o', 'lstart=', '-p', '1'],
                env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', TZ: 'UTC' },
              })
            ).stdout.trim();
      if (!observed) throw new Error('Missing start time');
      await record(observed);
      // An uninspectable process with the recorded start may be the guest itself.
      await expect(driver.remove('work')).rejects.toMatchObject({
        name: 'BareDrainRefusedError',
        outcome: 'not-applied',
      });
      await record('different incarnation');
      expect((await driver.get('work'))?.drain?.status).toBe('drained');
      await driver.remove('work');
      expect(await driver.get('work')).toBeUndefined();
    });

    it.each([
      'invalid state',
      'deeply nested state',
      'missing state',
      'missing workspace',
      'no contents',
    ])('force removes a pod with %s', async (damage) => {
      await driver.create(image, 'work');
      const id = (await driver.get('work'))?.instanceId;
      if (!id) throw new Error('Missing identity');
      const pod = join(root, 'work');
      // An interrupted state write can leave its temporary behind.
      if (damage !== 'no contents') await writeFile(join(pod, `.state-${id}`), '');
      if (damage === 'invalid state') await writeFile(join(pod, 'state.json'), '{bad');
      if (damage === 'deeply nested state')
        await writeFile(join(pod, 'state.json'), '['.repeat(200_000));
      if (damage === 'missing state' || damage === 'no contents') await rm(join(pod, 'state.json'));
      if (damage === 'missing workspace' || damage === 'no contents')
        await rm(join(pod, 'workspace'), { recursive: true });
      await expect(driver.remove('work')).rejects.toBeDefined();
      // An unreadable identity cannot satisfy an identity expectation.
      await expect(driver.forceRemove('work', { expectedInstanceId: id })).rejects.toBeDefined();
      await access(pod);
      await driver.forceRemove('work');
      expect(await readdir(root)).toEqual([]);
    });

    it.each([[], ['workspace'], ['state.json'], ['.state-backup']])(
      'refuses to force remove a damaged directory holding unrelated files beside %j',
      async (...entries: string[]) => {
        await mkdir(join(root, 'work'));
        await writeFile(join(root, 'work', 'notes'), 'keep');
        for (const entry of entries)
          if (entry === 'workspace') await mkdir(join(root, 'work', entry));
          else await writeFile(join(root, 'work', entry), '{"unrelated":true}');
        await expect(driver.forceRemove('work')).rejects.toBeDefined();
        expect((await readdir(join(root, 'work'))).sort()).toEqual(['notes', ...entries].sort());
      },
    );

    it('force removes a readable pod that also holds unrelated files', async () => {
      await driver.create(image, 'work');
      await writeFile(join(root, 'work', '.DS_Store'), 'metadata');
      await driver.forceRemove('work');
      expect(await readdir(root)).toEqual([]);
      await expect(driver.forceRemove('absent')).rejects.toMatchObject({
        providerDiagnostic: expect.stringMatching(/does not exist/) as string,
      });
    });

    it('observes an independent process in the workspace', async () => {
      await driver.create(image, 'work');
      const child = spawn(
        python,
        ['-c', 'import sys,time; print("ready", flush=True); time.sleep(30)'],
        {
          cwd: join(root, 'work', 'workspace'),
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      try {
        await once(child.stdout, 'data');
        const observation = (await driver.get('work'))?.drain;
        expect(observation).toMatchObject({ status: 'not-drained' });
        if (observation?.status !== 'not-drained') throw new Error('Missing process observation');
        expect(observation.pids).toContain(child.pid);
        await expect(driver.remove('work')).rejects.toMatchObject({
          name: 'BareDrainRefusedError',
        });
      } finally {
        child.kill();
        await once(child, 'exit');
      }
      await driver.remove('work');
    });

    it.skipIf(platform !== 'linux')(
      'counts an uninspectable same-user process outside the attribution scope',
      async () => {
        await driver.create(image, 'work');
        const child = spawn(
          python,
          [
            '-c',
            'import ctypes,time; ctypes.CDLL(None).prctl(4,0,0,0,0); print("ready",flush=True); time.sleep(30)',
          ],
          {
            cwd: join(root, 'work', 'workspace'),
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        try {
          await once(child.stdout, 'data');
          const observation = (await driver.get('work'))?.drain;
          expect(observation).toMatchObject({ status: 'drained' });
          if (observation?.status !== 'drained') throw new Error('Missing drained observation');
          expect(observation.uninspectable).toBeGreaterThan(0);
        } finally {
          child.kill();
          await once(child, 'exit');
        }
        await driver.remove('work');
      },
    );

    it.skipIf(platform !== 'linux')('ignores an unreaped same-user zombie', async () => {
      await driver.create(image, 'work');
      const child = spawn(
        python,
        [
          '-c',
          'import os,time; p=os.fork();\nif p == 0: os._exit(0)\ntime.sleep(.2); print("ready",flush=True); time.sleep(30)',
        ],
        {
          cwd: directory,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      try {
        await once(child.stdout, 'data');
        expect((await driver.get('work'))?.drain?.status).toBe('drained');
        await driver.remove('work');
      } finally {
        child.kill();
        await once(child, 'exit');
      }
    });

    it.skipIf(platform !== 'linux')('ignores non-ASCII names on unrelated processes', async () => {
      await driver.create(image, 'work');
      const child = spawn(
        python,
        [
          '-c',
          'import ctypes,time; ctypes.CDLL(None).prctl(15, "é".encode(),0,0,0); print("ready",flush=True); time.sleep(30)',
        ],
        {
          cwd: directory,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      try {
        await once(child.stdout, 'data');
        await driver.remove('work');
      } finally {
        child.kill();
        await once(child, 'exit');
      }
    });

    it.skipIf(platform !== 'linux')(
      'detects a live worker after its thread-group leader exits',
      async () => {
        await driver.create(image, 'work');
        const child = spawn(
          python,
          [
            '-c',
            'import ctypes,threading,time; threading.Thread(target=lambda: time.sleep(30)).start(); print("ready",flush=True); f=ctypes.CDLL(None).pthread_exit; f.argtypes=[ctypes.c_void_p]; f(None)',
          ],
          {
            cwd: join(root, 'work', 'workspace'),
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        try {
          await once(child.stdout, 'data');
          await vi.waitFor(async () => {
            expect(await readFile(`/proc/${String(child.pid)}/stat`, 'utf8')).toMatch(
              /^\d+ \(.*\) Z /,
            );
          });
          const observation = (await driver.get('work'))?.drain;
          expect(observation).toMatchObject({ status: 'not-drained' });
          if (observation?.status !== 'not-drained') throw new Error('Missing live observation');
          expect(observation.pids).toContain(child.pid);
          await expect(driver.remove('work')).rejects.toMatchObject({
            name: 'BareDrainRefusedError',
            reason: 'live',
            outcome: 'not-applied',
          });
        } finally {
          child.kill();
          await once(child, 'exit');
        }
        await driver.forceRemove('work');
      },
    );

    it.skipIf(platform !== 'linux')('detects a worker with a private workspace cwd', async () => {
      await driver.create(image, 'work');
      const child = spawn(
        python,
        [
          '-c',
          'import ctypes,os,sys,threading,time\ndef worker():\n if ctypes.CDLL(None,use_errno=True).unshare(0x200) != 0: os._exit(2)\n os.chdir(sys.argv[1]); print("ready",flush=True); time.sleep(30)\nthreading.Thread(target=worker).start(); time.sleep(30)',
          join(root, 'work', 'workspace'),
        ],
        {
          cwd: directory,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      try {
        await Promise.race([
          once(child.stdout, 'data'),
          once(child, 'exit').then(() => {
            throw new Error('Worker exited before entering workspace');
          }),
        ]);
        const observation = (await driver.get('work'))?.drain;
        expect(observation).toMatchObject({ status: 'not-drained' });
        if (observation?.status !== 'not-drained') throw new Error('Missing live worker');
        expect(observation.pids).toContain(child.pid);
        await expect(driver.remove('work')).rejects.toMatchObject({
          reason: 'live',
          outcome: 'not-applied',
        });
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill();
          await once(child, 'exit');
        }
      }
      await driver.forceRemove('work');
    });

    it('does not match a restored incarnation while preserving metadata', async () => {
      await driver.create(image, 'work', { metadata: { token: 'mine' } });
      const original = await driver.get('work');
      expect(original?.instanceId).toBeTruthy();
      expect(await resolveCreation(driver, 'work', 'token', 'mine')).toEqual({
        status: 'matching',
        instanceId: original?.instanceId,
      });
      const archive = join(directory, 'pod.tar');
      await driver.export('work', archive);
      await driver.remove('work');
      await driver.import(archive, 'work', root);
      const pod = await driver.get('work');
      expect(pod?.metadata).toEqual({ token: 'mine' });
      expect(pod?.instanceId).not.toBe(original?.instanceId);
      expect(await resolveCreation(driver, 'work', 'token', 'mine')).toMatchObject({
        status: 'different',
        instanceId: pod?.instanceId,
      });
    });

    it('does not observe a differently cased name as the created pod', async () => {
      await driver.create(image, 'work');
      expect(await driver.get('WORK')).toBeUndefined();
    });

    it('does not attribute a differently cased replacement to a creation observation', async () => {
      await driver.create(image, 'work', { metadata: { token: 'same' } });
      const ready = join(directory, 'observing');
      const proceed = join(directory, 'continue');
      const observing = create({
        python,
        root,
        startFence: () => true,
        exec: (request) =>
          exec(
            request.args?.[5] === 'creation-read'
              ? injectBareSource(
                  request,
                  '\n        directory(place)\n        directory(os.path.join(place,',
                  `\n        if operation == 'creation-read':\n            write_exclusive(${JSON.stringify(ready)}, b'')\n            while entry(${JSON.stringify(proceed)}) is None:\n                time.sleep(.01)\n        directory(place)\n        directory(os.path.join(place,`,
                )
              : request,
          ),
      });
      const observation = resolveCreation(observing, 'work', 'token', 'same');
      try {
        await vi.waitFor(() => lstat(ready), { timeout: 2000 });
        await driver.remove('work');
        await driver.create(image, 'WORK', { metadata: { token: 'same' } });
      } finally {
        await writeFile(proceed, '');
      }
      expect((await observation).status).toBe('undecidable');
    });

    it('publishes initial metadata with both stopped and running pods', async () => {
      await driver.create(image, 'work', { metadata: { 'user.token': 'first' } });
      expect((await driver.get('work'))?.metadata).toEqual({ 'user.token': 'first' });
      await driver.remove('work');
      await driver.launch(image, 'work', { metadata: { 'user.token': 'second' } });
      expect((await driver.get('work'))?.metadata).toEqual({ 'user.token': 'second' });
    });

    it('refuses stale lifecycle expectations before changing a replacement', async () => {
      await driver.create(image, 'work');
      const old = (await driver.get('work'))?.instanceId;
      if (!old) throw new Error('Missing identity');
      await driver.remove('work');
      await driver.create(image, 'work');
      const actual = (await driver.get('work'))?.instanceId;
      const options = { expectedInstanceId: old };
      const calls = [
        () => driver.start('work', options),
        () => driver.stop('work', { timeoutSeconds: 1, ...options }),
        () => driver.forceStop('work', options),
        () => driver.restart('work', options),
        () => driver.pause('work', options),
        () => driver.resume('work', options),
        () => driver.remove('work', options),
        () => driver.forceRemove('work', options),
      ];
      for (const call of calls) {
        await expect(call()).rejects.toMatchObject({
          expectedInstanceId: old,
          actualInstanceId: actual,
          outcome: 'not-applied',
        });
        await expect(call()).rejects.toBeInstanceOf(PodReplacedError);
      }
      expect((await driver.get('work'))?.status).toBe('stopped');
    });

    it('reports a stale identity before consulting a refusing start fence', async () => {
      await driver.create(image, 'work');
      const refusing = create({
        exec,
        python,
        root,
        startFence: () => true,
        startFenceIdentity: () => false,
      });
      await expect(refusing.start('work', { expectedInstanceId: 'old' })).rejects.toBeInstanceOf(
        PodReplacedError,
      );
    });

    it('refuses every expectation for a legacy pod with no stored identity', async () => {
      await driver.create(image, 'work');
      const statePath = join(root, 'work', 'state.json');
      await writeFile(statePath, JSON.stringify({ status: 'stopped', metadata: {} }));
      expect((await driver.get('work'))?.instanceId).toBeUndefined();
      const options = { expectedInstanceId: 'old' };
      const calls = [
        () => driver.start('work', options),
        () => driver.stop('work', { timeoutSeconds: 1, ...options }),
        () => driver.forceStop('work', options),
        () => driver.restart('work', options),
        () => driver.pause('work', options),
        () => driver.resume('work', options),
        () => driver.remove('work', options),
        () => driver.forceRemove('work', options),
      ];
      for (const call of calls)
        await expect(call()).rejects.toMatchObject({
          expectedInstanceId: 'old',
          actualInstanceId: undefined,
        });
      expect((await driver.get('work'))?.instanceId).toBeUndefined();
    });

    it('reports an absent pod for every identity-conditional call', async () => {
      const options = { expectedInstanceId: 'old' };
      const calls = [
        () => driver.start('work', options),
        () => driver.stop('work', { timeoutSeconds: 1, ...options }),
        () => driver.forceStop('work', options),
        () => driver.restart('work', options),
        () => driver.pause('work', options),
        () => driver.resume('work', options),
        () => driver.remove('work', options),
        () => driver.forceRemove('work', options),
      ];
      for (const call of calls)
        await expect(call()).rejects.toMatchObject({
          providerDiagnostic: expect.stringMatching(/does not exist/) as string,
        });
    });

    it('gives an archive restore a fresh identity and refuses an old removal', async () => {
      await driver.create(image, 'work');
      const id = (await driver.get('work'))?.instanceId;
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      await driver.start('work');
      await driver.forceStop('work');
      expect((await driver.get('work'))?.instanceId).toBe(id);
      const archive = join(directory, 'work.tar');
      await driver.export('work', archive);
      await driver.forceRemove('work');
      await driver.create(image, 'work');
      const intervening = (await driver.get('work'))?.instanceId;
      await driver.forceRemove('work');
      await driver.import(archive, 'work', root);
      const restored = (await driver.get('work'))?.instanceId;
      expect(restored).toBeTruthy();
      expect(restored).not.toBe(id);
      expect(restored).not.toBe(intervening);
      if (!id) throw new Error('Missing identity');
      await expect(driver.forceRemove('work', { expectedInstanceId: id })).rejects.toBeInstanceOf(
        PodReplacedError,
      );
      await driver.forceRemove('work');
      await driver.create(image, 'work');
      expect((await driver.get('work'))?.instanceId).not.toBe(id);
    });

    it('assigns a fresh identity when importing an archive with legacy state', async () => {
      const archive = join(directory, 'legacy.tar');
      await writeFile(
        archive,
        Buffer.concat([
          tarEntry('workspace', '5'),
          tarEntry('state.json', '0', '', '{"status":"stopped","metadata":{}}'),
          Buffer.alloc(1024),
        ]),
      );
      await driver.import(archive, 'work', root);
      expect((await driver.get('work'))?.instanceId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
    });

    it('presents the stored identity to restart and import fences', async () => {
      const seen: unknown[] = [];
      const fenced = create({
        exec,
        python,
        root,
        startFence: () => true,
        startFenceIdentity: (pod) => {
          seen.push(pod);
          return true;
        },
      });
      await fenced.launch(image, 'work');
      const id = (await fenced.get('work'))?.instanceId;
      await fenced.restart('work');
      const archive = join(directory, 'running.tar');
      await fenced.export('work', archive);
      await fenced.forceRemove('work');
      await fenced.import(archive, 'work', root);
      const restored = (await fenced.get('work'))?.instanceId;
      expect(restored).not.toBe(id);
      expect(seen).toEqual([
        { name: 'work', instanceId: id },
        { name: 'work', instanceId: id },
        { name: 'work', instanceId: restored },
      ]);
    });

    it('presents the observed identity when starting without an expectation', async () => {
      const seen: unknown[] = [];
      const fenced = create({
        exec,
        python,
        root,
        startFence: () => true,
        startFenceIdentity: (pod) => {
          seen.push(pod);
          return true;
        },
      });
      await fenced.create(image, 'work');
      const id = (await fenced.get('work'))?.instanceId;
      await fenced.start('work');
      expect(seen).toEqual([{ name: 'work', instanceId: id }]);
    });

    it('does not start a replacement created while the start fence is waiting', async () => {
      await driver.create(image, 'work');
      const old = (await driver.get('work'))?.instanceId;
      const entered = barrier();
      const release = barrier();
      const fenced = create({
        exec,
        python,
        root,
        startFence: () => true,
        startFenceIdentity: async () => {
          entered.release();
          await release.reached;
          return true;
        },
      });
      const starting = expect(fenced.start('work')).rejects.toBeInstanceOf(PodReplacedError);
      await entered.reached;
      await driver.remove('work');
      await driver.create(image, 'work');
      const replacement = await driver.get('work');
      expect(replacement?.instanceId).not.toBe(old);
      release.release();
      await starting;
      expect((await driver.get('work'))?.status).toBe('stopped');
    });

    /** Apply settings through the same parsing boundary used by consumers. */
    async function apply(input: unknown) {
      const parsed = parseApplyRequest(input);
      if (!parsed.ok) throw new Error(parsed.error);
      return driver.apply('work', parsed.value);
    }

    /** Keep the first helper inside its lock until the second operation is dispatched. */
    function interleave(operation: string, statement: string) {
      const entered = barrier();
      const attempted = barrier();
      const ready = join(directory, 'ready');
      const next = join(directory, 'next');
      const first = create({
        python,
        exec: async (request) => {
          if (request.args?.[5] !== operation) return exec(request);
          const indent = /^ */.exec(statement)?.[0] ?? '';
          const running = exec(
            injectBareSource(
              request,
              statement,
              [
                'import time',
                `write_exclusive(${JSON.stringify(ready)}, b'')`,
                `while entry(${JSON.stringify(next)}) is None:`,
                '    time.sleep(.01)',
                statement.trimStart(),
              ]
                .map((line) => indent + line)
                .join('\n'),
            ),
          );
          await vi.waitFor(() => lstat(ready));
          entered.release();
          return running;
        },
        root,
        startFence: () => true,
      });
      const second = create({
        python,
        exec: async (request) => {
          attempted.release();
          return exec(request);
        },
        root,
        startFence: () => true,
      });
      return {
        first,
        second,
        entered: entered.reached,
        attempted: attempted.reached,
        proceed: () => writeFile(next, ''),
      };
    }

    it('presents the published identity to a start fence after staged creation', async () => {
      const pair = interleave('create', '            publish_pod(payload)');
      const creating = pair.first.create(image, 'work');
      await pair.entered;
      let presented: string | undefined;
      const contention = join(directory, 'contention');
      const fenced = create({
        python,
        root,
        startFence: () => true,
        startFenceIdentity: (pod) => {
          presented = pod.instanceId;
          return true;
        },
        exec: (request) =>
          exec(
            request.args?.[5] === 'read'
              ? injectBareSource(
                  request,
                  '        except FileExistsError:',
                  `        except FileExistsError:\n            if operation == 'read' and entry(${JSON.stringify(contention)}) is None:\n                write_exclusive(${JSON.stringify(contention)}, b'')`,
                )
              : request,
          ),
      });
      const starting = fenced.start('work');
      try {
        await vi.waitFor(() => lstat(contention), { timeout: 2000 });
      } finally {
        await pair.proceed();
      }
      await Promise.all([starting, creating]);
      expect(presented).toBe((await driver.get('work'))?.instanceId);
      expect(presented).toBeTruthy();
    });

    it('rechecks running state before removal across driver instances', async () => {
      await driver.create(image, 'work');
      const pair = interleave('start', '    write_state(pod, state)');
      const starting = pair.first.start('work');
      await pair.entered;
      const removing = expect(pair.second.remove('work')).rejects.toMatchObject({
        providerDiagnostic: expect.stringMatching(/running/) as string,
      });
      await pair.attempted;
      await pair.proceed();
      await starting;
      await removing;
      await expect(driver.get('work')).resolves.toMatchObject({ status: 'running' });
    });

    it('holds the pod lock from the identity check through removal', async () => {
      await driver.create(image, 'work');
      const id = (await driver.get('work'))?.instanceId;
      if (!id) throw new Error('Missing identity');
      const pair = interleave('remove', '            retire_pod(token)\n        else:');
      const removing = pair.first.remove('work', { expectedInstanceId: id });
      await pair.entered;
      const creating = pair.second.create(image, 'work');
      await pair.attempted;
      expect(await readFile(join(root, 'work', 'state.json'), 'utf8')).toContain(id);
      await pair.proceed();
      await removing;
      await creating;
      expect((await driver.get('work'))?.instanceId).not.toBe(id);
    });

    it('keeps settings written concurrently with metadata', async () => {
      await driver.launch(image, 'work');
      const pair = interleave('metadata', '        write_state(pod, state)');
      const metadata = pair.first.setMetadata('work', { title: 'saved' });
      await pair.entered;
      const parsed = parseApplyRequest({ nice: { action: 'set', value: 19 } });
      if (!parsed.ok) throw new Error(parsed.error);
      const setting = pair.second.apply('work', parsed.value);
      await pair.attempted;
      await pair.proceed();
      await metadata;
      expect((await setting).nice?.status).toBe('configured-only');
      expect(JSON.parse(await readFile(join(root, 'work', 'state.json'), 'utf8'))).toMatchObject({
        nice: 19,
        metadata: { title: 'saved' },
      });
    });

    it('lets an admitted guest outlive stop and rejects subsequent admission', async () => {
      await driver.launch(image, 'work');
      const workspace = join(root, 'work', 'workspace');
      const guest = driver.exec('work', [
        '/bin/sh',
        '-c',
        ': > entered; while [ ! -f leave ]; do /bin/sleep .02; done',
      ]);
      try {
        await vi.waitFor(() => lstat(join(workspace, 'entered')));
        await driver.stop('work', { timeoutSeconds: 1 });
        await expect(driver.exec('work', ['/usr/bin/touch', 'late'])).rejects.toThrow(
          /not running/,
        );
      } finally {
        await writeFile(join(workspace, 'leave'), '');
        await guest;
      }
      expect(await readdir(workspace)).toEqual(['entered', 'leave']);
    });

    it('rejects an exec waiting behind stop without starting the guest', async () => {
      await driver.launch(image, 'work');
      const pair = interleave('stop', '    write_state(pod, state)');
      const stopping = pair.first.forceStop('work');
      await pair.entered;
      const admission = expect(
        pair.second.exec('work', ['/usr/bin/touch', 'late']),
      ).rejects.toThrow(/not running/);
      await pair.attempted;
      await pair.proceed();
      await stopping;
      await admission;
      expect(await readdir(join(root, 'work', 'workspace'))).toEqual([]);
    });

    it('keeps admission closed when a restart fence refuses', async () => {
      await driver.launch(image, 'work');
      const fenced = create({ exec, python, root, startFence: () => false });
      await expect(fenced.restart('work')).rejects.toMatchObject({ name: 'StartRefusedError' });
      await expect(driver.exec('work', ['/usr/bin/touch', 'late'])).rejects.toThrow(/not running/);
      expect(await readdir(join(root, 'work', 'workspace'))).toEqual([]);
    });

    it('refuses exec for a pod that does not exist without calling it ambiguous', async () => {
      const failure: unknown = await driver
        .exec('absent', ['/usr/bin/true'])
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toMatchObject({ name: 'BareAdmissionError' });
      expect((failure as Error).message).toBe('Bare pod does not exist: absent');
    });

    it('refuses exec when the pod state is missing', async () => {
      await driver.create(image, 'work');
      await rm(join(root, 'work', 'state.json'));
      await expect(driver.exec('work', ['/usr/bin/true'])).rejects.toMatchObject({
        name: 'TypeError',
        message: 'Invalid bare state',
        outcome: 'failed',
      });
    });

    it('refuses exec when the pod directory is empty', async () => {
      await driver.create(image, 'work');
      await rm(join(root, 'work', 'state.json'));
      await rm(join(root, 'work', 'workspace'), { recursive: true });
      await expect(driver.exec('work', ['/usr/bin/true'])).rejects.toMatchObject({
        name: 'TypeError',
        message: 'Invalid bare state',
        outcome: 'failed',
      });
    });

    it('does not treat a differently cased slot as the requested pod', async (context) => {
      await driver.create(image, 'work');
      try {
        await lstat(join(root, 'WORK'));
      } catch {
        context.skip();
      }
      await expect(driver.exec('WORK', ['/usr/bin/true'])).rejects.toThrow(
        'Bare pod does not exist: WORK',
      );
    });

    it('does not diagnose a replaced slot as missing state', async () => {
      await driver.create(image, 'work');
      await rm(join(root, 'work', 'state.json'));
      const pair = interleave(
        'admit',
        "            data = json.loads(read_private('state.json', dir_fd=fd))",
      );
      const pending = pair.first.exec('work', ['/usr/bin/true']);
      await pair.entered;
      await rm(join(root, 'work'), { recursive: true });
      await mkdir(join(root, 'work'));
      await pair.proceed();
      await expect(pending).rejects.toMatchObject({ name: 'BareAdmissionError' });
    });

    it('reads state from the observed directory when its name moves away', async () => {
      await driver.launch(image, 'work');
      const pair = interleave(
        'admit',
        "            data = json.loads(read_private('state.json', dir_fd=fd))",
      );
      const pending = pair.first.exec('work', ['/usr/bin/true']);
      await pair.entered;
      await rename(join(root, 'work'), join(root, 'held'));
      await pair.proceed();
      await expect(pending).rejects.not.toMatchObject({ message: 'Invalid bare state' });
      await rename(join(root, 'held'), join(root, 'work'));
    });

    it('reads the held directory when the slot moves away and is restored during lookup', async () => {
      await driver.launch(image, 'work');
      const statement = "            data = json.loads(read_private('state.json', dir_fd=fd))";
      const moved = create({
        python,
        root,
        startFence: () => true,
        exec: (request) => {
          if (request.args?.[5] !== 'admit') return exec(request);
          return exec(
            injectBareSource(
              request,
              statement,
              [
                "            os.rename(place, place + '-held')",
                '            try:',
                "                data = json.loads(read_private('state.json', dir_fd=fd))",
                '            finally:',
                "                os.rename(place + '-held', place)",
              ].join('\n'),
            ),
          );
        },
      });
      await expect(moved.exec('work', ['/usr/bin/true'])).resolves.toMatchObject({ exitCode: 0 });
    });

    it('reports the observed absence when a slot is published afterward', async () => {
      const pair = interleave(
        'admit',
        "        raise MissingSlot('Bare pod does not exist: ' + name)",
      );
      const pending = pair.first.exec('work', ['/usr/bin/true']);
      await pair.entered;
      await mkdir(join(root, 'work'));
      await pair.proceed();
      await expect(pending).rejects.toThrow('Bare pod does not exist: work');
    });

    it('keeps the node lock while removal runs after the caller loses its reply', async () => {
      await driver.create(image, 'work');
      const entered = join(directory, 'entered');
      const release = join(directory, 'release');
      let pending: ReturnType<typeof exec> | undefined;
      const disconnected = create({
        python,
        root,
        startFence: () => true,
        exec: async (request) => {
          if (request.args?.[5] !== 'remove') return exec(request);
          pending = exec(
            injectBareSource(
              request,
              '            retire_pod(token)\n        else:',
              [
                '            import time',
                `            write_exclusive(${JSON.stringify(entered)}, b'')`,
                `            while entry(${JSON.stringify(release)}) is None:`,
                '                time.sleep(.01)',
                '            retire_pod(token)',
                '        else:',
              ].join('\n'),
            ),
          );
          await vi.waitFor(() => lstat(entered));
          throw new Error('lost removal reply');
        },
      });
      try {
        await expect(disconnected.remove('work')).rejects.toMatchObject({
          name: 'MutationError',
          outcome: 'indeterminate',
          cause: { message: 'lost removal reply' },
        });
        const startError: unknown = await driver.start('work').catch((error: unknown) => error);
        expect(startError).toBeInstanceOf(BareLockError);
        expect(startError).toMatchObject({
          name: 'BareLockError',
          path: join(root, '.container-pods-work.lock'),
          outcome: 'not-applied',
        });
      } finally {
        await writeFile(release, '');
        if (pending) expect((await pending).exitCode).toBe(0);
      }
      await expect(driver.get('work')).resolves.toBeUndefined();
    }, 10000);

    it('leaves an interrupted fenced transaction locked for its owner', async () => {
      await driver.launch(image, 'work');
      const operations: (string | undefined)[] = [];
      const disconnected = create({
        python,
        root,
        startFence: () => true,
        exec: async (request) => {
          operations.push(request.args?.[5]);
          const result = await exec(request);
          if (request.args?.[5] === 'prepare-restart') throw new Error('lost restart reply');
          return result;
        },
      });
      const lock = join(root, '.container-pods-work.lock');
      await expect(disconnected.restart('work')).rejects.toMatchObject({
        name: 'MutationError',
        outcome: 'indeterminate',
        cause: { message: 'lost restart reply' },
      });
      expect(await readFile(lock, 'utf8')).toMatch(/^[\da-f-]{36}$/);
      expect(operations).toEqual(['prepare-restart']);
    });

    it('refuses to reopen admission with a mismatched transaction token', async () => {
      await driver.launch(image, 'work');
      const wrongOwner = create({
        python,
        root,
        startFence: () => true,
        exec: (request) => {
          if (request.args?.[5] !== 'finish-restart') return exec(request);
          const args = [...request.args];
          args[8] = 'different-owner';
          return exec({ ...request, args });
        },
      });
      const lock = join(root, '.container-pods-work.lock');
      await expect(wrongOwner.restart('work')).rejects.toMatchObject({
        name: 'BareLockError',
        path: lock,
        outcome: 'indeterminate',
      });
      expect(await readFile(lock, 'utf8')).toMatch(/^[\da-f-]{36}$/);
      expect(JSON.parse(await readFile(join(root, 'work', 'state.json'), 'utf8'))).toMatchObject({
        status: 'stopped',
      });
    });

    it('reports an occupied lock as a structured refusal before closing admission', async () => {
      await driver.launch(image, 'work');
      const lock = join(root, '.container-pods-work.lock');
      await writeFile(lock, 'another-holder');
      const calls: string[] = [];
      const guarded = create({
        python,
        root,
        startFence: () => true,
        exec: (request) => {
          calls.push(request.args?.[5] ?? '');
          return exec(request);
        },
      });
      await expect(guarded.forceStop('work')).rejects.toMatchObject({
        outcome: 'failed',
        name: 'BareLockError',
        path: lock,
      });
      expect(calls).toEqual(['stop']);
      expect(JSON.parse(await readFile(join(root, 'work', 'state.json'), 'utf8'))).toMatchObject({
        status: 'running',
      });
    });

    it('reports lock-release failure after closing admission as indeterminate', async () => {
      await driver.launch(image, 'work');
      const calls: string[] = [];
      const guarded = create({
        python,
        root,
        startFence: () => true,
        exec: (request) => {
          calls.push(request.args?.[5] ?? '');
          return exec(
            injectBareSource(
              request,
              '            release_lock()',
              '            raise LockError()',
            ),
          );
        },
      });
      const lock = join(root, '.container-pods-work.lock');
      await expect(guarded.forceStop('work')).rejects.toMatchObject({
        outcome: 'indeterminate',
        name: 'BareLockError',
        path: lock,
      });
      expect(calls).toEqual(['stop']);
      expect(JSON.parse(await readFile(join(root, 'work', 'state.json'), 'utf8'))).toMatchObject({
        status: 'stopped',
      });
      expect(await readFile(lock, 'utf8')).toBeTruthy();
    });

    it('refuses a journal naming a sibling pod without deleting either entry', async () => {
      await driver.create(image, 'other');
      const journal = join(root, '.container-pods-work.stage');
      await writeFile(journal, JSON.stringify(join(root, 'other')));
      await expect(driver.get('work')).rejects.toMatchObject({
        name: 'BareJournalError',
        path: journal,
      });
      await expect(driver.get('other')).resolves.toMatchObject({ status: 'stopped' });
      await expect(readFile(journal, 'utf8')).resolves.toContain('other');
    });

    it('rejects a corrupt tail after both required archive entries', async () => {
      const archive = join(directory, 'damaged.tar');
      const prefix = [
        tarEntry('workspace', '5'),
        tarEntry('state.json', '0', '', '{"status":"stopped","metadata":{}}'),
      ];
      for (const tail of [
        Buffer.alloc(0),
        Buffer.alloc(512),
        Buffer.concat([Buffer.alloc(512, 88), Buffer.alloc(1024)]),
        Buffer.concat([
          tarEntry('pax', 'x', '', 'bad pax record'),
          tarEntry('workspace/file', '0'),
          Buffer.alloc(1024),
        ]),
        Buffer.concat([
          tarEntry('pax', 'x', '', '15 mtime=1_000\n'),
          tarEntry('workspace/file', '0'),
          Buffer.alloc(1024),
        ]),
        Buffer.concat([
          tarEntry('pax', 'x', '', '13 uname=bob\n'),
          tarEntry('workspace/file', '0'),
          Buffer.alloc(1024),
        ]),
        Buffer.concat([
          tarEntry('pax', 'x', '', '11 uname=X\n').map((byte, index) =>
            index === 512 + 9 ? 0xff : byte,
          ),
          tarEntry('workspace/file', '0'),
          Buffer.alloc(1024),
        ]),
      ]) {
        await writeFile(archive, Buffer.concat([...prefix, tail]));
        await expect(driver.import(archive, 'work', root)).rejects.toMatchObject({
          providerDiagnostic: expect.stringMatching(/archive/i) as string,
        });
        expect(await readdir(root)).toEqual([]);
      }
    });

    it.each([
      { field: 'name', member: tarEntry(Buffer.from('workspace/\xff', 'latin1'), '0') },
      { field: 'symlink target', member: tarEntry('workspace/link', '2', Buffer.from([0xff])) },
    ])(
      'refuses invalid UTF-8 in a plain tar header $field before publication',
      async ({ member }) => {
        const archive = join(directory, 'invalid-name.tar');
        await writeFile(
          archive,
          Buffer.concat([
            tarEntry('workspace', '5'),
            tarEntry('state.json', '0', '', '{"status":"stopped","metadata":{}}'),
            member,
            Buffer.alloc(1024),
          ]),
        );
        await expect(driver.import(archive, 'work', root)).rejects.toMatchObject({
          providerDiagnostic: expect.stringMatching(/archive.*UTF-8/i) as string,
        });
        expect(await readdir(root)).toEqual([]);
      },
    );

    it.each([
      {
        pax: '23 path=workspace/file\n',
        member: tarEntry(Buffer.from('workspace/\xff', 'latin1'), '0'),
      },
      { pax: '19 linkpath=target\n', member: tarEntry('workspace/link', '2', Buffer.from([0xff])) },
    ])('refuses invalid physical headers even with PAX overrides', async ({ pax, member }) => {
      const archive = join(directory, 'invalid-physical.tar');
      await writeFile(
        archive,
        Buffer.concat([
          tarEntry('workspace', '5'),
          tarEntry('state.json', '0', '', '{"status":"stopped","metadata":{}}'),
          tarEntry('pax', 'x', '', pax),
          member,
          Buffer.alloc(1024),
        ]),
      );
      await expect(driver.import(archive, 'work', root)).rejects.toMatchObject({
        providerDiagnostic: expect.stringMatching(/archive.*UTF-8/i) as string,
      });
      expect(await readdir(root)).toEqual([]);
    });

    it('rejects text-only executor results while preserving received text', async () => {
      await driver.launch(image, 'work');
      const textOnly = create({
        python,
        root,
        startFence: () => true,
        exec: async (request) => {
          const result = await exec(request);
          return {
            stdout: result.stdout,
            stderr: result.stderr,
            exitCode: result.exitCode,
            signal: result.signal,
          };
        },
      });
      await expect(textOnly.exec('work', [python, '-c', "print('hello')"])).rejects.toMatchObject({
        name: 'BareExecutorError',
        stdout: 'hello\n',
      });
    });

    it('allows a retry after the stage owner marker cannot be written', async () => {
      const failing = create({
        python,
        root,
        startFence: () => true,
        exec: (request) =>
          exec(
            request.args?.[5] === 'create'
              ? injectBareSource(
                  request,
                  "        write_exclusive(os.path.join(stage, 'owner'), json.dumps(identity).encode('ascii'))",
                  '        raise OSError("injected marker failure")',
                )
              : request,
          ),
      });
      await expect(failing.create(image, 'work')).rejects.toThrow();
      await expect(driver.create(image, 'work')).resolves.toBeUndefined();
    });

    it('returns the observed guest signal for either output stream', async () => {
      await driver.launch(image, 'work');
      for (const fd of [1, 2]) {
        const result = await driver.exec('work', [
          python,
          '-c',
          `import os, signal; os.write(${String(fd)}, b'guest'); os.kill(os.getpid(), signal.SIGTERM)`,
        ]);
        expect(result).toMatchObject({ signal: 'SIGTERM', exitCode: null });
        expect(fd === 1 ? result.stdout : result.stderr).toBe('guest');
      }
    });

    it('streams 64 MiB without retaining it in the supervisor', async () => {
      await driver.launch(image, 'work');
      const rss = join(root, 'work', 'workspace', 'peak-rss');
      const observed = create({
        python,
        root,
        startFence: () => true,
        exec: (request) =>
          exec(
            injectBareSource(
              request,
              '_, status = os.waitpid(pid, 0)',
              [
                '_, status = os.waitpid(pid, 0)',
                'import resource',
                `with open(${JSON.stringify(rss)}, 'w') as measurement:`,
                '    print(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss, file=measurement)',
              ].join('\n'),
            ),
          ),
      });
      const result = await observed.exec('work', [
        python,
        '-c',
        'import sys\nfor _ in range(64):\n    sys.stdout.buffer.write(b"abc\\x00" * 262144)',
      ]);
      const digest = createHash('sha256');
      const chunk = Buffer.from('abc\0'.repeat(262144));
      for (let i = 0; i < 64; i++) digest.update(chunk);
      expect(result).toMatchObject({ exitCode: 0, stderr: '' });
      expect(result.stdoutBytes?.length).toBe(64 * 1024 * 1024);
      expect(
        createHash('sha256')
          .update(result.stdoutBytes ?? '')
          .digest('hex'),
      ).toBe(digest.digest('hex'));
      const nativePeak = Number(await readFile(rss, 'utf8'));
      const peakBytes = platform === 'darwin' ? nativePeak : nativePeak * 1024;
      expect(peakBytes).toBeLessThan(48 * 1024 * 1024);
    });

    it('keeps binary output, including a guest line resembling the trailer', async () => {
      await driver.launch(image, 'work');
      const stdout = Buffer.from([0, 255, 127, 10, 13, 0, 128]);
      const stderr = Buffer.concat([
        Buffer.from([255, 0, 13]),
        Buffer.from('\ncontainer-pods-admission:00000000-0000-0000-0000-000000000000 exec\t13\n'),
        Buffer.from([0, 128, 10]),
      ]);
      const result = await driver.exec('work', [
        python,
        '-c',
        `import os; os.write(1, bytes.fromhex('${stdout.toString('hex')}')); os.write(2, bytes.fromhex('${stderr.toString('hex')}')); raise SystemExit(42)`,
      ]);
      expect(result).toMatchObject({
        exitCode: 42,
        signal: null,
        stdoutBytes: stdout,
        stderrBytes: stderr,
      });
      expect(result.stdout).toBe(stdout.toString('utf8'));
      expect(result.stderr).toBe(stderr.toString('utf8'));
    });

    it('keeps stderr written by a descendant after the trailer', async () => {
      await driver.launch(image, 'work');
      const observed = create({
        python,
        root,
        startFence: () => true,
        exec: (request) =>
          exec(
            injectBareSource(
              request,
              '\nemit_trailer(nonce, receipt, termination)',
              "\nemit_trailer(nonce, receipt, termination)\nwrite_exclusive('trailer-written', b'')",
            ),
          ),
      });
      const result = await observed.exec('work', [
        python,
        '-c',
        String.raw`
import os
import time

if os.fork() == 0:
    for _ in range(500):
        if os.path.exists('trailer-written'):
            os.write(2, b'\xa9\r\nlast')
            break
        time.sleep(.01)
    os._exit(0)

os.write(2, b'first\xc3')
raise SystemExit(42)
`,
      ]);
      expect(result).toMatchObject({
        exitCode: 42,
        stderr: 'firsté\r\nlast',
        stderrBytes: Buffer.from('firsté\r\nlast'),
      });
    });

    it('does not attribute supervisor death after collecting the guest exit to the guest', async () => {
      await driver.launch(image, 'work');
      const interrupted = create({
        python,
        root,
        startFence: () => true,
        exec: (request) =>
          exec(
            request.args?.[5] === 'admit'
              ? injectBareSource(
                  request,
                  '_, status = os.waitpid(pid, 0)',
                  '_, status = os.waitpid(pid, 0)\nos.kill(os.getpid(), signal.SIGTERM)',
                )
              : request,
          ),
      });
      await expect(
        interrupted.exec('work', ['/bin/sh', '-c', 'printf guest; printf diagnostic >&2; exit 42']),
      ).rejects.toMatchObject({
        name: 'BareAdmissionError',
        stdout: 'guest',
        stderr: 'diagnostic',
        stdoutBytes: Buffer.from('guest'),
        stderrBytes: Buffer.from('diagnostic'),
      });
    });

    it('round trips a file with a one microsecond mtime', async () => {
      await driver.create(image, 'work');
      const file = join(root, 'work', 'workspace', 'microsecond');
      await writeFile(file, 'data');
      await utimes(file, 0.000001, 0.000001);
      const archive = join(directory, 'microsecond.tar');
      await driver.export('work', archive);
      await driver.import(archive, 'copy', root);
      expect((await lstat(join(root, 'copy', 'workspace', 'microsecond'))).mtimeMs).toBeCloseTo(
        0.001,
        5,
      );
    });

    it('omits a slot removed after enumeration and reports corrupt remaining state', async () => {
      await driver.create(image, 'going');
      await driver.create(image, 'stays');
      const enumerated = barrier();
      const proceed = barrier();
      const inventory = create({
        python,
        root,
        startFence: () => true,
        exec: async (request) => {
          const result = await exec(request);
          if (request.args?.[5] === 'list') {
            enumerated.release();
            await proceed.reached;
          }
          return result;
        },
      });
      const listing = inventory.list();
      try {
        await enumerated.reached;
        await driver.remove('going');
      } finally {
        proceed.release();
      }
      await expect(listing).resolves.toMatchObject([{ name: 'stays' }]);
      await writeFile(join(root, 'stays', 'state.json'), 'invalid');
      await expect(inventory.list()).rejects.toThrow();
    });

    it('waits for removal of a slot whose workspace has already disappeared', async () => {
      await driver.create(image, 'going');
      const gone = join(directory, 'workspace-gone');
      const release = join(directory, 'finish-removal');
      const waiting = join(directory, 'inventory-waiting');
      const removing = create({
        python,
        root,
        startFence: () => true,
        exec: (request) =>
          exec(
            injectBareSource(
              request,
              '            retire_pod(token)\n        else:',
              [
                '            erase(quarantine)',
                `            write_exclusive(${JSON.stringify(gone)}, b'')`,
                `            while entry(${JSON.stringify(release)}) is None:`,
                '                time.sleep(.01)',
                '            retire_pod(token)',
                '        else:',
              ].join('\n'),
            ),
          ),
      });
      const inventory = create({
        python,
        root,
        startFence: () => true,
        exec: (request) =>
          exec(
            request.args?.[5] === 'inventory-read'
              ? injectBareSource(
                  request,
                  '        except FileExistsError:',
                  [
                    '        except FileExistsError:',
                    `            if entry(${JSON.stringify(waiting)}) is None:`,
                    `                write_exclusive(${JSON.stringify(waiting)}, b'')`,
                  ].join('\n'),
                )
              : request,
          ),
      });
      const removal = removing.remove('going');
      try {
        await vi.waitFor(() => lstat(gone));
        const listing = expect(inventory.list()).resolves.toEqual([]);
        try {
          await vi.waitFor(() => lstat(waiting));
        } finally {
          await writeFile(release, '');
          await listing;
        }
      } finally {
        await writeFile(release, '');
        await removal;
      }
    });

    it('passes the guest environment outside argv and preserves binary stdin', async () => {
      await driver.launch(image, 'work');
      const secret = 'private environment value 🪴';
      const bytes = Buffer.from([0, 255, 127, 10, 13, 0, 128]);
      const observed = create({
        python,
        root,
        startFence: () => true,
        exec: (request) => {
          const input = Buffer.from(request.stdin ?? '');
          const frame: unknown = JSON.parse(
            input.subarray(4, 4 + input.readUInt32BE()).toString('utf8'),
          );
          expect(frame).toMatchObject({ env: { TOKEN: secret } });
          const { nonce } = frame as { nonce: string };
          expect(nonce).toMatch(/^[\da-f-]{36}$/);
          for (const privateValue of [secret, nonce]) {
            expect(request.args?.join(' ')).not.toContain(privateValue);
            expect(Object.values(request.env ?? {}).join(' ')).not.toContain(privateValue);
          }
          return exec(request);
        },
      });
      await expect(
        observed.exec(
          'work',
          [
            python,
            '-I',
            '-c',
            'import os, sys; print(os.environ["TOKEN"]); print(sys.stdin.buffer.read().hex())',
          ],
          { env: { TOKEN: secret }, stdin: bytes },
        ),
      ).resolves.toMatchObject({
        exitCode: 0,
        stdout: secret + '\n' + bytes.toString('hex') + '\n',
      });
    });

    it('reports child death at the handoff as indeterminate', async () => {
      await driver.launch(image, 'work');
      const interrupted = create({
        python,
        root,
        startFence: () => true,
        exec: (request) =>
          exec(
            injectBareSource(
              request,
              '        exec_guest(env)',
              '        os.kill(os.getpid(), signal.SIGKILL)\n        exec_guest(env)',
            ),
          ),
      });
      await expect(
        interrupted.exec('work', ['/usr/bin/touch', 'unexpected']),
      ).rejects.toMatchObject({
        name: 'BareAdmissionError',
        stdout: '',
        stderr: '',
      });
      expect(await readdir(join(root, 'work', 'workspace'))).toEqual([]);
      await driver.forceStop('work');
    });

    it('does not create a lock if the admission supervisor could not spawn', async () => {
      await driver.launch(image, 'work');
      const interrupted = create({
        python,
        root,
        startFence: () => true,
        exec: (request) =>
          request.args?.[5] === 'admit' ? Promise.reject(new Error('spawn E2BIG')) : exec(request),
      });
      await expect(interrupted.exec('work', ['/bin/true'])).rejects.toThrow();
      const lock = join(root, '.container-pods-work.lock');
      await expect(lstat(lock)).rejects.toMatchObject({ code: 'ENOENT' });
      await driver.forceStop('work');
    });

    it('ignores Python startup and import configuration from the caller', async () => {
      const startup = join(directory, 'startup.py');
      await writeFile(startup, 'raise RuntimeError("caller startup code ran")');
      await writeFile(join(directory, 'tarfile.py'), 'raise RuntimeError("caller module loaded")');
      await writeFile(join(directory, 'json.py'), 'raise RuntimeError("caller module loaded")');
      vi.stubEnv('PYTHONPATH', directory);
      vi.stubEnv('PYTHONSTARTUP', startup);
      vi.stubEnv('PYTHONHOME', join(directory, 'missing-python-home'));
      vi.stubEnv('PYTHONINSPECT', '1');
      try {
        const archive = join(directory, 'backup.tar');
        await driver.launch(image, 'work');
        await driver.export('work', archive);
        await expect(driver.list()).resolves.toMatchObject([{ name: 'work' }]);
        await expect(driver.exec('work', ['/bin/echo', 'guest'])).resolves.toMatchObject({
          exitCode: 0,
          stdout: 'guest\n',
          stderr: '',
        });
        expect(await readdir(join(root, 'work', 'workspace'))).toEqual([]);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('reports an old interpreter before creating a lock or workspace', async () => {
      const operations: (string | undefined)[] = [];
      const old = create({
        python,
        root,
        startFence: () => true,
        exec: (request) => {
          const args = [...(request.args ?? [])];
          operations.push(args[5]);
          // Run the real preflight with an older version tuple.
          const source = args[4];
          if (!source) throw new Error('Expected inline Python source');
          args[4] = 'import sys\nsys.version_info = (3, 9, 6)\n' + source;
          return exec({ ...request, args });
        },
      });
      await expect(old.create(image, 'work')).rejects.toMatchObject({
        name: 'BarePythonVersionError',
        path: python,
        version: '3.9.6',
        message: `Bare node requires Python 3.12 or later at ${python}`,
        providerDiagnostic: '3.9.6',
      });
      expect(operations).toEqual(['create']);
      expect(await readdir(root)).toEqual([]);
    });

    it('isolates admission from guest startup variables and preserves stderr', async () => {
      await driver.launch(image, 'work');
      await apply({ nice: { action: 'set', value: 19 } });
      const startup = join(directory, 'startup');
      const marker = join(directory, 'startup-marker');
      await writeFile(startup, 'echo unexpected; /usr/bin/touch "$MARKER"');
      const clean = await driver.exec('work', ['/bin/sh', '-c', 'printf guest-error >&2']);
      expect(clean).toMatchObject({ exitCode: 0, stdout: '', stderr: 'guest-error' });
      const observed = create({
        python,
        root,
        startFence: () => true,
        exec: (request) => {
          if (request.args?.[5] === 'admit') {
            expect(Object.keys(request.env ?? {}).sort()).toEqual(['LC_ALL', 'PATH']);
          }
          return exec(request);
        },
      });
      const result = await observed.exec('work', ['/bin/sh', '-c', 'printf guest-error >&2'], {
        env: {
          SHELLOPTS: 'xtrace',
          BASH_ENV: startup,
          MARKER: marker,
          LD_PRELOAD: join(directory, 'no-such-library.so'),
          DYLD_PRINT_LIBRARIES: '1',
          DYLD_INSERT_LIBRARIES: '',
          DYLD_LIBRARY_PATH: directory,
        },
      });
      // Guest startup diagnostics vary by platform. The trusted launcher
      // contributes no diagnostics and the guest's final bytes survive intact.
      expect(result.exitCode).toBe(0);
      expect(result.stderr.endsWith('guest-error')).toBe(true);
      expect(result.stderr).not.toContain('container-pods-admission');
      expect(result.stdout).toBe('');
      await expect(lstat(marker)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('adds guest variables to the default environment and lets them override it', async () => {
      await driver.launch(image, 'work');
      const read = async (env?: Record<string, string>) =>
        (
          await driver.exec(
            'work',
            ['/bin/sh', '-c', 'printf "%s|%s|%s" "$PATH" "$LC_ALL" "$EXTRA"'],
            env && { env },
          )
        ).stdout;
      expect(await read()).toBe('/usr/bin:/bin|C|');
      expect(await read({ EXTRA: 'added' })).toBe('/usr/bin:/bin|C|added');
      expect(await read({ PATH: '/bin' })).toBe('/bin|C|');
    });

    it('refuses to publish a workspace containing a socket', async () => {
      await driver.create(image, 'work');
      const archive = join(directory, 'existing.tar');
      await writeFile(archive, 'existing backup');
      const socket = createServer();
      const address = join(root, 'work', 'workspace', 'sock');
      await new Promise<void>((resolve, reject) => {
        socket.once('error', reject);
        socket.listen(address, resolve);
      });
      try {
        await expect(driver.export('work', archive)).rejects.toMatchObject({
          providerDiagnostic: expect.stringMatching(/unsupported archive entry/i) as string,
        });
        expect(await readFile(archive, 'utf8')).toBe('existing backup');
      } finally {
        await new Promise<void>((resolve) => {
          socket.close(() => {
            resolve();
          });
        });
      }
    });

    it('does not replace a pod slot that appears at publication', async () => {
      const competing = create({
        python,
        exec: (request) =>
          exec(
            request.args?.[5] === 'create'
              ? injectBareSource(
                  request,
                  '            publish_pod(payload)',
                  '            os.mkdir(pod)\n            publish_pod(payload)',
                )
              : request,
          ),
        root,
        startFence: () => true,
      });
      await expect(competing.create(image, 'work')).rejects.toThrow();
      expect(await readdir(join(root, 'work'))).toEqual([]);
    });

    it('reports acknowledged publication despite failed cleanup and verifies ownership on recovery', async () => {
      await driver.create(image, 'work');
      const archive = join(directory, 'backup.tar');
      const failing = create({
        python,
        exec: (request) =>
          exec(
            request.args?.[5] === 'export'
              ? injectBareSource(
                  request,
                  'def clean_stage(force=False, expected=None):',
                  [
                    'def clean_stage(force=False, expected=None):',
                    '    if entry(journal) is not None:',
                    '        raise OSError("injected cleanup failure")',
                  ].join('\n'),
                )
              : request,
          ),
        root,
        startFence: () => true,
      });
      await expect(failing.export('work', archive)).resolves.toBeUndefined();
      await driver.import(archive, 'restored', root);
      const journal = join(root, '.container-pods-work.stage');
      const stage = (await readdir(directory)).find((name) =>
        name.startsWith('.container-pods-work.'),
      );
      if (!stage) throw new Error('Expected retained archive stage');
      const marker = join(directory, stage, 'owner');
      const token = await readFile(marker, 'utf8');
      await writeFile(marker, 'foreign');
      await expect(driver.get('work')).rejects.toMatchObject({
        name: 'BareJournalError',
        path: journal,
      });
      await expect(readFile(marker, 'utf8')).resolves.toBe('foreign');
      await writeFile(marker, token);
      const foreignArchive = join(directory, stage, 'archive');
      await writeFile(foreignArchive, 'foreign archive', { flag: 'wx' });
      await expect(driver.get('work')).rejects.toMatchObject({
        name: 'BareJournalError',
        path: journal,
      });
      await expect(readFile(foreignArchive, 'utf8')).resolves.toBe('foreign archive');
      await rm(foreignArchive);
      await driver.get('work');
      expect((await readdir(root)).sort()).toEqual(['restored', 'work']);
      await expect(lstat(marker)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it.skipIf(platform !== 'darwin')(
      'can clean a failed create with an immutable image file',
      async () => {
        const source = join(image, 'immutable');
        await writeFile(source, 'kept');
        expect((await exec({ command: '/usr/bin/chflags', args: ['uchg', source] })).exitCode).toBe(
          0,
        );
        try {
          const failing = create({
            python,
            root,
            startFence: () => true,
            exec: (request) =>
              exec(
                request.args?.[5] === 'create'
                  ? injectBareSource(
                      request,
                      '            publish_pod(payload)',
                      '            raise OSError("injected publication failure")',
                    )
                  : request,
              ),
          });
          await expect(failing.create(image, 'work')).rejects.toMatchObject({
            providerDiagnostic: expect.stringContaining('injected publication failure') as string,
          });
          expect(await readdir(root)).toEqual([]);
          expect(await readFile(source, 'utf8')).toBe('kept');
          expect((await exec({ command: '/bin/ls', args: ['-lO', source] })).stdout).toContain(
            'uchg',
          );
        } finally {
          expect(
            (await exec({ command: '/usr/bin/chflags', args: ['nouchg', source] })).exitCode,
          ).toBe(0);
        }
      },
    );

    it('leaves the published archive in place if its publication reply is lost', async () => {
      await driver.create(image, 'work');
      const archive = join(directory, 'backup.tar');
      await writeFile(archive, 'old bytes');
      const interrupted = create({
        exec: async (request) => {
          const result = await exec(request);
          if (request.args?.[5] === 'export' && result.exitCode === 0) {
            throw new Error('lost publication reply');
          }
          return result;
        },
        python,
        root,
        startFence: () => true,
      });
      await expect(interrupted.export('work', archive)).rejects.toMatchObject({
        name: 'MutationError',
        outcome: 'indeterminate',
        cause: { message: 'lost publication reply' },
      });
      await driver.import(archive, 'restored', root);
      expect(await readdir(root)).toEqual(['restored', 'work']);
    });

    it('preserves workspace data, modes, links and admission state in an archive', async () => {
      const marker = join(directory, 'outside');
      const archive = join(directory, 'backup.tar');
      await writeFile(marker, 'outside');
      await mkdir(join(image, 'scripts'));
      await chmod(join(image, 'scripts'), 0o753);
      await writeFile(join(image, 'scripts', 'run'), 'data', { mode: 0o640 });
      await symlink(marker, join(image, 'outside-link'));
      await driver.launch(image, 'work');
      const live = join(root, 'work', 'workspace');
      await link(join(live, 'scripts', 'run'), join(live, 'scripts', 'alias'));
      const timestamp = new Date('2022-01-02T03:04:05.125Z');
      await utimes(join(live, 'scripts', 'run'), timestamp, timestamp);
      await utimes(join(live, 'scripts'), timestamp, timestamp);
      await expect(driver.get('WORK')).resolves.toBeUndefined();
      await expect(driver.forceRemove('WORK')).rejects.toThrow();
      await driver.setMetadata('work', { 'user.label': 'one\ntwo' });
      expect((await apply({ nice: { action: 'set', value: 19 } })).nice?.status).toBe(
        'configured-only',
      );
      await expect(driver.create(image, 'work')).rejects.toThrow();
      await writeFile(archive, 'old bytes');
      await driver.export('work', archive);
      await driver.import(archive, 'copy', root);
      const workspace = join(root, 'copy', 'workspace');
      expect(await readlink(join(workspace, 'outside-link'))).toBe(marker);
      expect(await readFile(join(workspace, 'scripts', 'run'), 'utf8')).toBe('data');
      expect((await lstat(join(workspace, 'scripts'))).mode & 0o777).toBe(0o753);
      expect((await lstat(join(workspace, 'scripts', 'run'))).mode & 0o777).toBe(0o640);
      expect((await lstat(join(workspace, 'scripts', 'run'))).mtimeMs).toBe(timestamp.getTime());
      expect(await readFile(join(workspace, 'scripts', 'alias'), 'utf8')).toBe('data');
      expect((await lstat(join(workspace, 'scripts'))).mtimeMs).toBe(timestamp.getTime());
      expect(await driver.get('copy')).toMatchObject({
        status: 'running',
        metadata: { 'user.label': 'one\ntwo' },
      });
      const sample = await driver.samples('copy');
      expect(Object.keys(sample)).toEqual(['diskBytes']);
      // Allocated space includes directories and the link itself, without counting
      // a hard-linked file twice or following the symlink out of the workspace.
      const entries = await Promise.all(
        ['', 'outside-link', 'scripts', 'scripts/run'].map((path) => lstat(join(workspace, path))),
      );
      expect(sample.diskBytes?.workspace).toBe(
        entries.reduce((blocks, entry) => blocks + entry.blocks, 0) * 512,
      );
      const priority = await driver.exec('copy', [
        python,
        '-I',
        '-S',
        '-B',
        '-c',
        'import os; print(os.getpriority(os.PRIO_PROCESS, 0))',
      ]);
      expect(priority.stdout.trim()).toBe('19');
      const fenced = create({ exec, python, root, startFence: () => false });
      await expect(fenced.import(archive, 'refused', root)).rejects.toMatchObject({
        name: 'StartRefusedError',
      });
      await driver.stop('copy', { timeoutSeconds: 1 });
      await driver.remove('copy');
      expect(await readFile(marker, 'utf8')).toBe('outside');
      expect(await readdir(root)).toEqual(['work']);
    });

    it('cleans up a failed import and refuses a symlink in a managed slot', async () => {
      const archive = join(directory, 'invalid.tar');
      await writeFile(archive, 'invalid bytes');
      await expect(driver.import(archive, 'work', root)).rejects.toThrow();
      expect(await readdir(root)).toEqual([]);
      await symlink(image, join(root, 'work'));
      await expect(driver.launch(image, 'work')).rejects.toThrow();
      await expect(driver.forceRemove('work')).rejects.toThrow();
      expect(await readdir(image)).toEqual([]);
    });

    it('refuses to write through archive links and preserves a destination directory', async () => {
      const archive = join(directory, 'archive.tar');
      const marker = join(directory, 'sentinel');
      await writeFile(marker, 'original');
      for (const entries of [
        [tarEntry('workspace/link', '2', directory), tarEntry('workspace/link/sentinel', '0')],
        [
          tarEntry('workspace', '5'),
          tarEntry('workspace/link', '2', directory),
          tarEntry('workspace/link/nested', '2', marker),
          tarEntry('state.json', '0'),
        ],
        [tarEntry('workspace/link', '1', marker), tarEntry('workspace/link', '0')],
        [tarEntry('../sentinel', '0')],
      ]) {
        await writeFile(archive, Buffer.concat([...entries, Buffer.alloc(1024)]));
        await expect(driver.import(archive, 'work', root)).rejects.toThrow();
        expect(await readFile(marker, 'utf8')).toBe('original');
        expect(await readdir(root)).toEqual([]);
      }
      await driver.create(image, 'work');
      await rm(archive);
      await mkdir(archive);
      const before = (await readdir(directory)).sort();
      await expect(driver.export('work', archive)).rejects.toThrow();
      expect(await readdir(archive)).toEqual([]);
      expect((await readdir(directory)).sort()).toEqual(before);
    });

    it('refuses a FIFO in an imported workspace before publication', async () => {
      const archive = join(directory, 'fifo.tar');
      await writeFile(
        archive,
        Buffer.concat([
          tarEntry('workspace', '5'),
          tarEntry('state.json', '0'),
          tarEntry('workspace/fifo', '6'),
          Buffer.alloc(1024),
        ]),
      );
      await expect(driver.import(archive, 'work', root)).rejects.toMatchObject({
        providerDiagnostic: expect.stringMatching(/unsupported archive entry/i) as string,
      });
      expect(await readdir(root)).toEqual([]);
    });

    it('keeps the prior archive when the tar writer fails after producing bytes', async () => {
      const archive = join(directory, 'archive.tar');
      await writeFile(archive, 'existing backup');
      await driver.create(image, 'work');
      const before = (await readdir(directory)).sort();
      let wroteStage = false;
      const failing = create({
        python,
        exec: async (request) => {
          if (request.args?.[5] !== 'export') return exec(request);
          wroteStage = true;
          return exec(
            injectBareSource(
              request,
              '            create_archive(payload)',
              [
                '            with open(payload, "wb") as partial:',
                '                partial.write(b"partial backup")',
                '            raise OSError("injected archive failure")',
              ].join('\n'),
            ),
          );
        },
        root,
        startFence: () => true,
      });
      await expect(failing.export('work', archive)).rejects.toMatchObject({
        providerDiagnostic: expect.stringContaining('injected archive failure') as string,
      });
      expect(wroteStage).toBe(true);
      expect(await readFile(archive, 'utf8')).toBe('existing backup');
      expect((await readdir(directory)).sort()).toEqual(before);
    });

    it('applies absolute nice from a measured nonzero inherited value and restores it on clear', async () => {
      await driver.launch(image, 'work');
      driver = create({
        python,
        exec: (request) =>
          request.args?.[5] === 'admit'
            ? exec({
                ...request,
                command: python,
                args: [
                  '-I',
                  '-S',
                  '-B',
                  '-c',
                  // BSD nice can proceed after a failed setpriority. Make
                  // establishing the fixture's priority a checked operation.
                  'import os, sys; os.setpriority(os.PRIO_PROCESS, 0, 10); os.execv(sys.argv[1], sys.argv[1:])',
                  request.command,
                  ...(request.args ?? []),
                ],
              })
            : exec(request),
        root,
        startFence: () => true,
      });
      const probe = [
        python,
        '-I',
        '-S',
        '-B',
        '-c',
        'import os; print(os.getpriority(os.PRIO_PROCESS, 0))',
      ] as const;
      const baseline = await driver.exec('work', probe);
      expect(baseline).toMatchObject({ exitCode: 0, stderr: '' });
      const inherited = Number(baseline.stdout.trim());
      expect(inherited).toBeGreaterThan(0);
      expect(inherited).toBeLessThan(19);
      const target = Math.min(inherited + 3, 19);
      await apply({ nice: { action: 'set', value: target } });
      const result = await driver.exec('work', probe, {
        env: { POSIXLY_CORRECT: '1' },
      });
      expect(result.stdout.trim()).toBe(String(target));
      await expect(driver.exec('work', ['/bin/sh', '-c', 'exit 79'])).resolves.toMatchObject({
        exitCode: 79,
        stderr: '',
      });
      await expect(driver.exec('work', ['/bin/sh', '-c', 'exit 255'])).resolves.toMatchObject({
        exitCode: 255,
        signal: null,
      });
      await apply({ nice: { action: 'clear' } });
      expect((await driver.exec('work', probe)).stdout.trim()).toBe(String(inherited));
    });

    it('honors the node privilege boundary for nice −20', async () => {
      const privilege = await exec({
        command: python,
        args: [
          '-I',
          '-S',
          '-B',
          '-c',
          `import errno, os, sys
try:
    os.setpriority(os.PRIO_PROCESS, 0, -20)
except OSError as error:
    if error.errno not in (errno.EACCES, errno.EPERM):
        raise
    sys.exit(2)
`,
        ],
      });
      expect(privilege.stderr).toBe('');
      expect([0, 2]).toContain(privilege.exitCode);
      await driver.launch(image, 'work');
      await apply({ nice: { action: 'set', value: -20 } });
      if (privilege.exitCode === 0) {
        // A privileged runner must still demonstrate exact read-back.
        await expect(
          driver.exec('work', [
            python,
            '-I',
            '-S',
            '-B',
            '-c',
            'import os; print(os.getpriority(os.PRIO_PROCESS, 0))',
          ]),
        ).resolves.toMatchObject({ exitCode: 0, stdout: '-20\n' });
        return;
      }
      await expect(
        driver.exec('work', ['/usr/bin/touch', 'should-not-run']),
      ).rejects.toBeInstanceOf(BareSettingError);
      await expect(lstat(join(root, 'work', 'workspace', 'should-not-run'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });

    it.skipIf(platform !== 'darwin')(
      'reads the macOS background mark inside the started command',
      async () => {
        // The public getpriority API reads the current process's Darwin mark.
        const source = join(directory, 'probe.c');
        const probe = join(directory, 'probe');
        await writeFile(
          source,
          `#include <sys/resource.h>
#include <errno.h>
#include <stdio.h>
int main(void) {
  errno = 0;
  int background = getpriority(PRIO_DARWIN_PROCESS, 0);
  if (errno != 0) return 1;
  printf("%d %d\\n", background, getpriority(PRIO_PROCESS, 0));
  return 0;
}
`,
        );
        const compiled = await exec({ command: 'cc', args: ['-o', probe, source] });
        expect(compiled.stderr).toBe('');
        expect(compiled.exitCode).toBe(0);
        await driver.launch(image, 'work');
        await apply({
          nice: { action: 'set', value: 15 },
          extensions: { darwinBackground: { action: 'set', value: true } },
        });
        expect(await driver.exec('work', [probe])).toMatchObject({ exitCode: 0, stdout: '1 15\n' });
        driver = create({
          python,
          exec: (request) =>
            request.args?.[5] === 'admit'
              ? exec({
                  ...request,
                  command: '/usr/sbin/taskpolicy',
                  args: ['-b', '--', request.command, ...(request.args ?? [])],
                })
              : exec(request),
          root,
          startFence: () => true,
        });
        await apply({ extensions: { darwinBackground: { action: 'clear' } } });
        expect(await driver.exec('work', [probe])).toMatchObject({ exitCode: 0, stdout: '1 15\n' });
        await apply({ extensions: { darwinBackground: { action: 'set', value: false } } });
        expect(
          await driver.exec('work', [probe], {
            env: { PATH: '/tmp', PYTHONPATH: directory, PYTHONHOME: '/missing' },
          }),
        ).toMatchObject({ exitCode: 0, stdout: '0 15\n' });
      },
    );
  });
}
