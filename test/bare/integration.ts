/** Verify node filesystem boundaries and process settings against the node interpreter. */
import { createHash } from 'node:crypto';
import {
  chmod,
  link,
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
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BareDriverOptions } from '../../src/bare-driver.js';
import { BareSettingError } from '../../src/bare/error.js';
import { inspectBareNode } from '../../src/bare/inspect.js';
import { createLocalExec } from '../../src/exec.js';
import type { PodDriver } from '../../src/pod-driver.js';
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
  create: (options: BareDriverOptions) => PodDriver,
): void {
  describe.skipIf(process.platform !== platform)('bare host behavior', () => {
    const exec = createLocalExec();
    let python: string;
    let directory: string;
    let root: string;
    let image: string;
    let driver: PodDriver;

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

    it('reports an executable that is not Python as unsupported', async () => {
      const report = await inspectBareNode({ exec, python: '/bin/echo', root });
      expect(report.python).toMatchObject({
        status: 'unsupported',
        value: { path: '/bin/echo', version: null },
      });
      expect(report.root.status).toBe('unknown');
      expect(await readdir(root)).toEqual([]);
    });

    it('reports missing and relative roots without creating them', async () => {
      const missing = join(directory, 'absent');
      const report = await inspectBareNode({ exec, python, root: missing });
      expect(report.root).toEqual({
        status: 'missing',
        value: { path: missing, exists: false, absolute: true, directory: false, owned: false },
      });
      expect(report.rename).toMatchObject({ status: 'unknown', value: null });
      const relative = await inspectBareNode({ exec, python, root: '.' });
      expect(relative.root.status).toBe('unsupported');
      expect(relative.root.value.absolute).toBe(false);
      expect(relative.rename.value).toBeNull();
      await expect(lstat(missing)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('reports a non-executable interpreter as unsupported', async () => {
      const path = join(directory, 'not-executable');
      await writeFile(path, 'not executable', { mode: 0o600 });
      const report = await inspectBareNode({ exec, python: path, root });
      expect(report.python.status).toBe('unsupported');
      expect(report.root.status).toBe('unknown');
      expect(report.rename.status).toBe('unknown');
    });

    it('distinguishes an absent path from an existing script with a missing launcher', async () => {
      const file = join(directory, 'ordinary-file');
      await writeFile(file, 'x');
      const absent = await inspectBareNode({ exec, python: join(file, 'python'), root });
      expect(absent.python.status).toBe('missing');
      const script = join(directory, 'bad-launcher');
      await writeFile(script, '#!/definitely-absent-interpreter\n', { mode: 0o700 });
      const broken = await inspectBareNode({ exec, python: script, root });
      expect(broken.python.status).toBe('unsupported');
      expect(broken.root.status).toBe('unknown');
    });

    it('agrees with driver creation when a zero file-size limit prevents the lock token', async () => {
      const limited = (request: Parameters<typeof exec>[0]) => {
        if (request.args?.[5] !== 'create') return exec(request);
        return exec({
          command: python,
          args: [
            '-I',
            '-S',
            '-B',
            '-c',
            'import os, resource, sys; resource.setrlimit(resource.RLIMIT_FSIZE, (0, 0)); os.execv(sys.argv[1], sys.argv[1:])',
            request.command,
            ...(request.args ?? []),
          ],
          env: request.env,
        });
      };
      const constrained = create({ exec: limited, python, root, startFence: () => true });
      await expect(constrained.create(image, 'control')).rejects.toMatchObject({
        name: 'BareLockError',
      });
      const report = await inspectBareNode({ exec: limited, python, root });
      expect(report.rename).toMatchObject({
        status: 'unsupported',
        value: { name: 'BareLockError' },
      });
      expect(await readdir(root)).toEqual([]);
    });

    it.skipIf(platform !== 'darwin')(
      'agrees with driver creation when the lock pathname is too long',
      async () => {
        let longRoot = directory;
        while (longRoot.length < 1009) {
          if (1009 - longRoot.length === 1) break;
          const length = Math.min(200, 1009 - longRoot.length - 1);
          longRoot = join(longRoot, 'x'.repeat(length));
          await mkdir(longRoot);
        }
        const constrained = create({ exec, python, root: longRoot, startFence: () => true });
        await expect(constrained.create(image, 'control')).rejects.toMatchObject({
          name: 'BareLockError',
        });
        const report = await inspectBareNode({ exec, python, root: longRoot });
        expect(report.rename.status).toBe('unsupported');
        expect(await readdir(longRoot)).toEqual([]);
      },
    );

    it.skipIf(platform !== 'darwin')(
      'uses the longest supported name at a path-length boundary',
      async () => {
        let boundaryRoot = directory;
        while (boundaryRoot.length < 865) {
          const remaining = 865 - boundaryRoot.length;
          if (remaining === 1) break;
          boundaryRoot = join(boundaryRoot, 'x'.repeat(Math.min(200, remaining - 1)));
          await mkdir(boundaryRoot);
        }
        const boundaryDriver = create({ exec, python, root: boundaryRoot, startFence: () => true });
        await boundaryDriver.create(image, 'short');
        await boundaryDriver.remove('short');
        await expect(boundaryDriver.create(image, 'a'.repeat(63))).rejects.toThrow();
        const report = await inspectBareNode({ exec, python, root: boundaryRoot });
        expect(report.rename.status).toBe('unsupported');
        expect(await readdir(boundaryRoot)).toEqual([]);
      },
    );

    it('uses an under-root image without consulting system temporary directories', async () => {
      const guarded = (request: Parameters<typeof exec>[0]) => {
        expect(request.args?.[4] ?? '').not.toContain('tempfile');
        return exec(request);
      };
      const report = await inspectBareNode({ exec: guarded, python, root });
      expect(report.rename.status).toBe('ok');
      expect(report.cleanup).toEqual({ status: 'ok', value: [] });
      expect(await readdir(root)).toEqual([]);
    });

    it('reports the real lifecycle failure if stage ownership cannot be written', async () => {
      const failStage = (request: Parameters<typeof exec>[0]) => {
        if (request.args?.[5] !== 'create') return exec(request);
        return exec(
          injectBareSource(
            request,
            "        write_exclusive(os.path.join(stage, 'owner'), json.dumps(identity).encode('ascii'))",
            "        raise PermissionError('stage owner denied')",
          ),
        );
      };
      const constrained = create({ exec: failStage, python, root, startFence: () => true });
      await expect(constrained.create(image, 'control')).rejects.toThrow('stage owner denied');
      const report = await inspectBareNode({ exec: failStage, python, root });
      expect(report.rename.status).toBe('unsupported');
      expect(report.rename.value).toMatchObject({ name: 'Error' });
      if (typeof report.rename.value !== 'object' || report.rename.value === null)
        throw new Error('Missing lifecycle error');
      expect(report.rename.value.message).toContain('stage owner denied');
      expect(await readdir(root)).toEqual([]);
    });

    it.skipIf(platform !== 'darwin')(
      'agrees with driver creation when inherited ACLs deny stage files',
      async () => {
        const ace = `${userInfo().username} deny add_file,directory_inherit,only_inherit`;
        const added = await exec({ command: '/bin/chmod', args: ['+a', ace, root] });
        expect(added.exitCode).toBe(0);
        try {
          await expect(driver.create(image, 'control')).rejects.toThrow();
          const report = await inspectBareNode({ exec, python, root });
          expect(report.rename).toMatchObject({ status: 'unsupported', value: { name: 'Error' } });
        } finally {
          const removed = await exec({ command: '/bin/chmod', args: ['-N', root] });
          expect(removed.exitCode).toBe(0);
        }
      },
    );

    it('reports a probe pod left after the driver removal fails', async () => {
      const failRemove = (request: Parameters<typeof exec>[0]) =>
        request.args?.[5] === 'remove'
          ? Promise.resolve({ exitCode: 1, signal: null, stdout: '', stderr: 'remove denied' })
          : exec(request);
      const report = await inspectBareNode({ exec: failRemove, python, root });
      expect(report.rename.status).toBe('unsupported');
      if (typeof report.rename.value !== 'object' || report.rename.value === null)
        throw new Error('Missing lifecycle error');
      expect(report.rename.value.message).toContain('remove denied');
      expect(report.cleanup.status).toBe('unsupported');
      expect(report.cleanup.value).toHaveLength(1);
      expect(report.cleanup.value[0]).toMatch(/\/inspect-[0-9a-f-]+x+$/);
    });

    it('audits the probe namespace when image cleanup is rejected', async () => {
      let audited = false;
      const disconnected = (request: Parameters<typeof exec>[0]) => {
        const source = request.args?.[4] ?? '';
        if (source.includes('os.rmdir(p)'))
          return Promise.reject(new Error('cleanup transport lost'));
        if (source.includes('os.listdir(r)')) audited = true;
        return exec(request);
      };
      const report = await inspectBareNode({ exec: disconnected, python, root });
      expect(audited).toBe(true);
      expect(report.rename.status).toBe('ok');
      expect(report.cleanup.status).toBe('unsupported');
      expect(report.cleanup.value.some((path) => path.endsWith('.image'))).toBe(true);
    });

    it('distinguishes an unverified audit from a known empty root', async () => {
      const blockedAudit = (request: Parameters<typeof exec>[0]) => {
        if (request.args?.[5] === 'remove')
          return Promise.resolve({
            exitCode: 1,
            signal: null,
            stdout: '',
            stderr: 'remove denied',
          });
        if (request.args?.[4]?.includes('os.path.join(r, x)'))
          return Promise.resolve({ exitCode: 1, signal: null, stdout: '', stderr: 'audit denied' });
        return exec(request);
      };
      const report = await inspectBareNode({ exec: blockedAudit, python, root });
      expect(report.rename.status).toBe('unsupported');
      if (typeof report.rename.value !== 'object' || report.rename.value === null)
        throw new Error('Missing lifecycle error');
      expect(report.rename.value.podName).toMatch(/^inspect-/);
      expect(report.cleanup.status).toBe('unknown');
      expect(report.cleanup.reason).toContain('could not be verified');
    });

    it('does not reuse an occupied probe namespace', async () => {
      let foreign = '';
      let attemptedCreate = false;
      const occupied = async (request: Parameters<typeof exec>[0]) => {
        if (request.args?.[4]?.includes('Probe namespace occupied')) {
          foreign = join(root, `.container-pods-${request.args[6] ?? ''}.stage`);
          await writeFile(foreign, 'foreign');
        }
        if (request.args?.[5] === 'create') attemptedCreate = true;
        return exec(request);
      };
      const report = await inspectBareNode({ exec: occupied, python, root });
      expect(report.rename.status).toBe('unsupported');
      expect(attemptedCreate).toBe(false);
      expect(await readFile(foreign, 'utf8')).toBe('foreign');
    });

    it('refuses lifecycle mutation when the root alias changes after setup', async () => {
      const alias = join(directory, 'alias');
      const replacement = join(directory, 'replacement');
      await mkdir(replacement);
      await symlink(root, alias);
      let swapped = false;
      const changing = async (request: Parameters<typeof exec>[0]) => {
        if (!swapped && request.args?.[5] === 'create') {
          swapped = true;
          await rm(alias);
          await symlink(replacement, alias);
        }
        return exec(request);
      };
      const report = await inspectBareNode({ exec: changing, python, root: alias });
      expect(swapped).toBe(true);
      expect(report.rename.status).not.toBe('ok');
      expect(report.cleanup.status).not.toBe('ok');
      expect(await readdir(replacement)).toEqual([]);
    });

    it('does not reject a usable root merely because its owner differs', async () => {
      const actualUid = process.getuid?.();
      if (actualUid === undefined) throw new Error('UID unavailable');
      const injected = async (request: Parameters<typeof exec>[0]) => {
        const args = [...(request.args ?? [])];
        const source = args[4] ?? '';
        args[4] = source.replace(
          'python, root = sys.argv[1:]',
          `python, root = sys.argv[1:]\nos.geteuid = lambda: ${String(actualUid + 1)}`,
        );
        return exec({ ...request, args });
      };
      const report = await inspectBareNode({ exec: injected, python, root });
      expect(report.root.status).toBe('ok');
      expect(report.ownership).toEqual({
        status: 'ok',
        value: { ownerUid: actualUid, effectiveUid: actualUid + 1, owned: false },
      });
      expect(report.rename.status).toBe('ok');
    });

    it('reports root facts only when the interpreter can observe them', async () => {
      const file = join(directory, 'ordinary-file');
      await writeFile(file, 'x');
      const alias = join(directory, 'root-alias');
      await symlink(root, alias);
      const dangling = join(directory, 'dangling');
      await symlink(join(directory, 'absent-target'), dangling);
      for (const observedRoot of [alias, join(file, 'child'), dangling]) {
        const available = await inspectBareNode({ exec, python, root: observedRoot });
        const unavailable = await inspectBareNode({
          exec,
          python: join(directory, 'absent-python'),
          root: observedRoot,
        });
        expect(unavailable.root.status).toBe('unknown');
        expect(available.root.status).toBe(observedRoot === alias ? 'ok' : 'missing');
      }
    });

    it('does not call an inaccessible root missing', async () => {
      const injected = async (request: Parameters<typeof exec>[0]) => {
        const args = [...(request.args ?? [])];
        const source = args[4] ?? '';
        expect(source).toContain('    info = os.stat(root)');
        args[4] = source.replace(
          '    info = os.stat(root)',
          "    raise PermissionError('inaccessible')",
        );
        return exec({ ...request, args });
      };
      const report = await inspectBareNode({ exec: injected, python, root });
      expect(report.root.status).toBe('unsupported');
      expect(report.root.value.exists).toBeNull();
      expect(report.root.value.directory).toBeNull();
      expect(report.rename.status).toBe('unknown');
    });

    it('uses normalized node paths while retaining supplied spellings', async () => {
      const report = await inspectBareNode({ exec, python: python + '/', root: root + '//' });
      expect(report.python.status).toBe('ok');
      expect(report.python.value.path).toBe(python + '/');
      expect(report.root.status).toBe('ok');
      expect(report.root.value.path).toBe(root + '//');
      expect(report.rename.status).toBe('ok');
      const invalid = await inspectBareNode({ exec, python, root: root + '/.' });
      expect(invalid.root.status).toBe('unsupported');
      expect(invalid.root.value.path).toBe(root + '/.');
      expect(invalid.python.status).toBe('ok');
    });

    it.skipIf(platform !== 'darwin')('reports the system interpreter version', async () => {
      const systemPython = '/usr/bin/python3';
      const observed = await exec({
        command: systemPython,
        args: ['-c', 'import sys; print(".".join(map(str, sys.version_info[:3])))'],
      });
      const version = observed.stdout.trim();
      const parts = version.split('.').map(Number);
      const supported = (parts[0] ?? 0) > 3 || ((parts[0] ?? 0) === 3 && (parts[1] ?? 0) >= 12);
      const report = await inspectBareNode({ exec, python: systemPython, root });
      expect(report.python).toEqual({
        status: supported ? 'ok' : 'unsupported',
        value: { path: systemPython, version },
      });
      expect(await readdir(root)).toEqual([]);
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

    it('rechecks running state before removal across driver instances', async () => {
      await driver.create(image, 'work');
      const pair = interleave('start', '    write_state(pod, state)');
      const starting = pair.first.start('work');
      await pair.entered;
      const removing = expect(pair.second.remove('work')).rejects.toThrow(/running/);
      await pair.attempted;
      await pair.proceed();
      await starting;
      await removing;
      await expect(driver.get('work')).resolves.toMatchObject({ status: 'running' });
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
              '        erase(pod)',
              [
                '        import time',
                `        write_exclusive(${JSON.stringify(entered)}, b'')`,
                `        while entry(${JSON.stringify(release)}) is None:`,
                '            time.sleep(.01)',
                '        erase(pod)',
              ].join('\n'),
            ),
          );
          await vi.waitFor(() => lstat(entered));
          throw new Error('lost removal reply');
        },
      });
      try {
        await expect(disconnected.remove('work')).rejects.toMatchObject({
          name: 'BareLockError',
          path: join(root, '.container-pods-work.lock'),
          cause: { message: 'lost removal reply' },
        });
        await expect(driver.start('work')).rejects.toMatchObject({ name: 'BareLockError' });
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
        name: 'BareLockError',
        path: lock,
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
      });
      expect(await readFile(lock, 'utf8')).toMatch(/^[\da-f-]{36}$/);
      expect(JSON.parse(await readFile(join(root, 'work', 'state.json'), 'utf8'))).toMatchObject({
        status: 'stopped',
      });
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
        await expect(driver.import(archive, 'work', root)).rejects.toThrow(/archive/i);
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
        await expect(driver.import(archive, 'work', root)).rejects.toThrow(/archive.*UTF-8/i);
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
      await expect(driver.import(archive, 'work', root)).rejects.toThrow(/archive.*UTF-8/i);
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
              '        erase(pod)',
              [
                '        erase(os.path.join(pod, "workspace"))',
                `        write_exclusive(${JSON.stringify(gone)}, b'')`,
                `        while entry(${JSON.stringify(release)}) is None:`,
                '            time.sleep(.01)',
                '        erase(pod)',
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
            request.args?.[5] === 'read'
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
        message: `Bare node requires Python 3.12 or later at ${python}; found 3.9.6`,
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
                  'def clean_stage():',
                  [
                    'def clean_stage():',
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
          await expect(failing.create(image, 'work')).rejects.toThrow(
            'injected publication failure',
          );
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
        name: 'BareLockError',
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
      await expect(driver.import(archive, 'work', root)).rejects.toThrow(
        /unsupported archive entry/i,
      );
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
      await expect(failing.export('work', archive)).rejects.toThrow('injected archive failure');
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
