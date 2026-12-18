/** Verify node filesystem boundaries and process settings against host utilities. */
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import type { ExecRequest } from '../../src/exec.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BareDriverOptions } from '../../src/bare-driver.js';
import { BareSettingError } from '../../src/bare/error.js';
import { createLocalExec } from '../../src/exec.js';
import type { PodDriver } from '../../src/pod-driver.js';
import { parseApplyRequest } from '../../src/settings.js';

/** Explicitly advance a test only when its peer reaches a known operation. */
function barrier() {
  let release!: () => void;
  const reached = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { reached, release };
}

/** Build a literal ustar header so fixture paths bypass the tar writer's normalization. */
function tarEntry(name: string, type: '0' | '1' | '2', link = ''): Buffer {
  const entry = Buffer.alloc(type === '0' ? 1024 : 512);
  entry.write(name);
  entry.write('0000644\0', 100);
  entry.write('0000000\0', 108);
  entry.write('0000000\0', 116);
  entry.write(type === '0' ? '00000000001\0' : '00000000000\0', 124);
  entry.write('00000000000\0', 136);
  entry.fill(32, 148, 156);
  entry.write(type, 156);
  entry.write(link, 157);
  entry.write('ustar\x0000', 257);
  const checksum = entry.subarray(0, 512).reduce((total, byte) => total + byte, 0);
  entry.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148);
  if (type === '0') entry.write('X', 512);
  return entry;
}

/** Run host-specific integration cases with the same image and root layout. */
export function runBareIntegration(
  platform: 'darwin' | 'linux',
  create: (options: BareDriverOptions) => PodDriver,
): void {
  describe.skipIf(process.platform !== platform)('bare host behavior', () => {
    const exec = createLocalExec();
    let directory: string;
    let root: string;
    let image: string;
    let driver: PodDriver;

    beforeEach(async () => {
      directory = await mkdtemp(join(tmpdir(), 'bare host\n'));
      root = join(directory, 'pods');
      image = join(directory, 'image');
      await mkdir(root);
      await mkdir(image);
      driver = create({ exec, node: process.execPath, root, startFence: () => true });
    });

    afterEach(async () => {
      await rm(directory, { recursive: true, force: true });
    });

    /** Apply settings through the same parsing boundary used by consumers. */
    async function apply(input: unknown) {
      const parsed = parseApplyRequest(input);
      if (!parsed.ok) throw new Error(parsed.error);
      return driver.apply('work', parsed.value);
    }

    /** Pause an operation before its next node command while a second driver contends. */
    function interleave(match: (request: ExecRequest) => boolean) {
      const entered = barrier();
      const proceed = barrier();
      const attempted = barrier();
      const first = create({
        node: process.execPath,
        exec: async (request) => {
          if (match(request)) {
            entered.release();
            await proceed.reached;
          }
          return exec(request);
        },
        root,
        startFence: () => true,
      });
      const second = create({
        node: process.execPath,
        exec: async (request) => {
          if (request.args?.[3] === 'lock') attempted.release();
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
        proceed: proceed.release,
      };
    }

    it('rechecks running state before removal across driver instances', async () => {
      await driver.create(image, 'work');
      const pair = interleave((request) => request.args?.[3] === 'write');
      const starting = pair.first.start('work');
      await pair.entered;
      const removing = expect(pair.second.remove('work')).rejects.toThrow(/running/);
      await pair.attempted;
      pair.proceed();
      await starting;
      await removing;
      await expect(driver.get('work')).resolves.toMatchObject({ status: 'running' });
    });

    it('keeps settings written concurrently with metadata', async () => {
      await driver.launch(image, 'work');
      const pair = interleave((request) => request.args?.[3] === 'write');
      const metadata = pair.first.setMetadata('work', { title: 'saved' });
      await pair.entered;
      const parsed = parseApplyRequest({ nice: { action: 'set', value: 19 } });
      if (!parsed.ok) throw new Error(parsed.error);
      const setting = pair.second.apply('work', parsed.value);
      await pair.attempted;
      pair.proceed();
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
      const pair = interleave((request) => request.cwd === workspace);
      const guest = pair.first.exec('work', [
        '/bin/sh',
        '-c',
        ': > entered; while [ ! -f leave ]; do /bin/sleep .02; done',
      ]);
      await pair.entered;
      const stopping = pair.second.stop('work', { timeoutSeconds: 1 });
      try {
        await pair.attempted;
        pair.proceed();
        await stopping;
        await expect(driver.exec('work', ['/usr/bin/touch', 'late'])).rejects.toThrow(
          /not running/,
        );
      } finally {
        pair.proceed();
        await writeFile(join(workspace, 'leave'), '');
        await guest;
      }
      expect(await readdir(workspace)).toEqual(['entered', 'leave']);
    });

    it('rejects an exec waiting behind stop without starting the guest', async () => {
      await driver.launch(image, 'work');
      const pair = interleave((request) => request.args?.[3] === 'write');
      const stopping = pair.first.forceStop('work');
      await pair.entered;
      const admission = expect(
        pair.second.exec('work', ['/usr/bin/touch', 'late']),
      ).rejects.toThrow(/not running/);
      await pair.attempted;
      pair.proceed();
      await stopping;
      await admission;
      expect(await readdir(join(root, 'work', 'workspace'))).toEqual([]);
    });

    it('keeps admission closed when a restart fence refuses', async () => {
      await driver.launch(image, 'work');
      const fenced = create({ exec, node: process.execPath, root, startFence: () => false });
      await expect(fenced.restart('work')).rejects.toMatchObject({ name: 'StartRefusedError' });
      await expect(driver.exec('work', ['/usr/bin/touch', 'late'])).rejects.toThrow(/not running/);
      expect(await readdir(join(root, 'work', 'workspace'))).toEqual([]);
    });

    it('names the lock left by an interrupted admission supervisor', async () => {
      await driver.launch(image, 'work');
      const interrupted = create({
        node: process.execPath,
        root,
        startFence: () => true,
        exec: (request) =>
          request.cwd
            ? Promise.resolve({ exitCode: null, signal: 'SIGKILL', stdout: '', stderr: '' })
            : exec(request),
      });
      await expect(interrupted.exec('work', ['/bin/true'])).rejects.toThrow(/start bare guest/);
      const lock = join(root, '.container-pods-work.lock');
      const holder = await readFile(lock, 'utf8');
      expect(holder).toMatch(/^[\da-f-]{36}$/);
      await expect(driver.forceStop('work')).rejects.toMatchObject({
        name: 'BareLockError',
        path: lock,
      });
      expect(await readFile(lock, 'utf8')).toBe(holder);
    }, 10000);

    it('does not load caller Node options or write caller coverage', async () => {
      const coverage = join(directory, 'coverage');
      await mkdir(coverage);
      vi.stubEnv('NODE_V8_COVERAGE', coverage);
      try {
        await expect(driver.list()).resolves.toEqual([]);
        expect(await readdir(coverage)).toEqual([]);
        vi.stubEnv('NODE_OPTIONS', '--require=/missing-bare-test-module');
        await expect(driver.list()).resolves.toEqual([]);
      } finally {
        vi.unstubAllEnvs();
      }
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
        node: process.execPath,
        root,
        startFence: () => true,
        exec: (request) => {
          if (request.cwd) {
            expect(Object.keys(request.env ?? {}).sort()).toEqual([
              'LC_ALL',
              'NODE_V8_COVERAGE',
              'PATH',
            ]);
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
        await expect(driver.export('work', archive)).rejects.toThrow(/unsupported archive entry/i);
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
        node: process.execPath,
        exec: async (request) => {
          if (request.args?.[3] === 'publish-pod') await mkdir(join(root, 'work'));
          return exec(request);
        },
        root,
        startFence: () => true,
      });
      await expect(competing.create(image, 'work')).rejects.toThrow();
      expect(await readdir(join(root, 'work'))).toEqual([]);
    });

    it('cleans a stage even if its creation reply is lost', async () => {
      let stageCreated = false;
      const interrupted = create({
        node: process.execPath,
        exec: async (request) => {
          if (request.args?.[3] === 'clean-stage' && stageCreated) {
            throw new Error('node unavailable for staging cleanup');
          }
          const result = await exec(request);
          if (request.args?.[3] === 'stage-pod') {
            stageCreated = true;
            throw new Error('lost staging reply');
          }
          return result;
        },
        root,
        startFence: () => true,
      });
      await expect(interrupted.create(image, 'work')).rejects.toMatchObject({
        errors: [expect.objectContaining({ message: 'lost staging reply' }), expect.any(Error)],
      });
      expect(
        (await readdir(root)).filter((entry) => entry.startsWith('.container-pods-work.')),
      ).toHaveLength(2);
      await driver.create(image, 'work');
      expect(await readdir(root)).toEqual(['work']);
    });

    it('leaves the published archive in place if its publication reply is lost', async () => {
      await driver.create(image, 'work');
      const archive = join(directory, 'backup.tar');
      await writeFile(archive, 'old bytes');
      const interrupted = create({
        exec: async (request) => {
          const result = await exec(request);
          if (request.args?.[3] === 'publish-archive' && result.exitCode === 0) {
            throw new Error('lost publication reply');
          }
          return result;
        },
        node: process.execPath,
        root,
        startFence: () => true,
      });
      await expect(interrupted.export('work', archive)).rejects.toThrow('lost publication reply');
      await driver.import(archive, 'restored', root);
      expect(await readdir(root)).toEqual(['restored', 'work']);
    });

    it('preserves workspace data, modes, links and admission state in an archive', async () => {
      const marker = join(directory, 'outside');
      const archive = join(directory, 'backup.tar');
      await writeFile(marker, 'outside');
      await mkdir(join(image, 'scripts'));
      await chmod(join(image, 'scripts'), 0o751);
      await writeFile(join(image, 'scripts', 'run'), 'data', { mode: 0o751 });
      await symlink(marker, join(image, 'outside-link'));
      await driver.launch(image, 'work');
      const live = join(root, 'work', 'workspace');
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
      expect((await lstat(join(workspace, 'scripts'))).mode & 0o777).toBe(0o751);
      expect((await lstat(join(workspace, 'scripts', 'run'))).mode & 0o777).toBe(0o751);
      expect((await lstat(join(workspace, 'scripts', 'run'))).mtimeMs).toBe(timestamp.getTime());
      expect((await lstat(join(workspace, 'scripts'))).mtimeMs).toBe(timestamp.getTime());
      expect(await driver.get('copy')).toMatchObject({
        status: 'running',
        metadata: { 'user.label': 'one\ntwo' },
      });
      const sample = await driver.samples('copy');
      expect(Object.keys(sample)).toEqual(['diskBytes']);
      expect(sample.diskBytes?.workspace).toBeGreaterThan(0);
      const priority = await driver.exec('copy', ['/bin/sh', '-c', '/bin/ps -o ni= -p "$$"']);
      expect(priority.stdout.trim()).toBe('19');
      const fenced = create({ exec, node: process.execPath, root, startFence: () => false });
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

    it('keeps the prior archive when the tar writer fails after producing bytes', async () => {
      const archive = join(directory, 'archive.tar');
      await writeFile(archive, 'existing backup');
      await driver.create(image, 'work');
      const before = (await readdir(directory)).sort();
      let wroteStage = false;
      const failing = create({
        node: process.execPath,
        exec: async (request) => {
          if (!request.command.endsWith('tar')) return exec(request);
          const fileFlag = request.args?.indexOf('-f') ?? -1;
          const output = fileFlag >= 0 ? request.args?.[fileFlag + 1] : undefined;
          if (!output || output === archive) throw new Error('Expected a separate archive stage');
          await writeFile(output, 'partial backup');
          wroteStage = true;
          return { exitCode: 1, signal: null, stdout: '', stderr: 'injected archive failure' };
        },
        root,
        startFence: () => true,
      });
      await expect(failing.export('work', archive)).rejects.toThrow('injected archive failure');
      expect(wroteStage).toBe(true);
      expect(await readFile(archive, 'utf8')).toBe('existing backup');
      expect((await readdir(directory)).sort()).toEqual(before);
    });

    it('applies absolute nice from a measured nonzero inherited value and restores it on clear', async () => {
      await driver.launch(image, 'work');
      driver = create({
        node: process.execPath,
        exec: (request) =>
          request.cwd?.endsWith('/workspace')
            ? exec({
                ...request,
                command: '/usr/bin/python3',
                args: [
                  '-ISB',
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
        '/usr/bin/python3',
        '-ISB',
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
      await apply({ nice: { action: 'clear' } });
      expect((await driver.exec('work', probe)).stdout.trim()).toBe(String(inherited));
    });

    it('honors the node privilege boundary for nice −20', async () => {
      const privilege = await exec({
        command: '/usr/bin/python3',
        args: [
          '-ISB',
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
            '/usr/bin/python3',
            '-ISB',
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
          node: process.execPath,
          exec: (request) =>
            request.cwd?.endsWith('/workspace')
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
            env: { PATH: '/tmp', PERL5OPT: '-MNoSuchModuleForAdmissionTest' },
          }),
        ).toMatchObject({ exitCode: 0, stdout: '0 15\n' });
      },
    );
  });
}
