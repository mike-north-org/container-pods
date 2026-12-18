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
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BareDriverOptions } from '../../src/bare-driver.js';
import { BareSettingError } from '../../src/bare/error.js';
import { createLocalExec } from '../../src/exec.js';
import type { PodDriver } from '../../src/pod-driver.js';
import { parseApplyRequest } from '../../src/settings.js';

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
      driver = create({ exec, root, startFence: () => true });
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

    it('preserves workspace data, modes, links and admission state in an archive', async () => {
      const marker = join(directory, 'outside');
      const archive = join(directory, 'backup.tar');
      await writeFile(marker, 'outside');
      await mkdir(join(image, 'scripts'));
      await chmod(join(image, 'scripts'), 0o751);
      await writeFile(join(image, 'scripts', 'run'), 'data', { mode: 0o751 });
      await symlink(marker, join(image, 'outside-link'));
      await driver.launch(image, 'work');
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
      expect(await driver.get('copy')).toMatchObject({
        status: 'running',
        metadata: { 'user.label': 'one\ntwo' },
      });
      const sample = await driver.samples('copy');
      expect(Object.keys(sample)).toEqual(['diskBytes']);
      expect(sample.diskBytes?.workspace).toBeGreaterThan(0);
      const priority = await driver.exec('copy', ['/bin/sh', '-c', '/bin/ps -o ni= -p "$$"']);
      expect(priority.stdout.trim()).toBe('19');
      const fenced = create({ exec, root, startFence: () => false });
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

    it('applies absolute nice from a nonzero inherited value and rejects unapplied nice', async () => {
      await driver.launch(image, 'work');
      // A relative change would produce a distinguishable result starting at 10.
      driver = create({
        exec: (request) =>
          request.cwd?.endsWith('/workspace')
            ? exec({
                ...request,
                command: '/usr/bin/nice',
                args: ['-n', '10', request.command, ...(request.args ?? [])],
              })
            : exec(request),
        root,
        startFence: () => true,
      });
      await apply({ nice: { action: 'set', value: 13 } });
      const result = await driver.exec('work', ['/bin/sh', '-c', '/bin/ps -o ni= -p "$$"'], {
        env: { POSIXLY_CORRECT: '1' },
      });
      expect(result.stdout.trim()).toBe('13');
      await expect(driver.exec('work', ['/bin/sh', '-c', 'exit 79'])).resolves.toMatchObject({
        exitCode: 79,
        stderr: '',
      });
      await apply({ nice: { action: 'set', value: -20 } });
      await expect(
        driver.exec('work', ['/usr/bin/touch', 'should-not-run']),
      ).rejects.toBeInstanceOf(BareSettingError);
      await expect(lstat(join(root, 'work', 'workspace', 'should-not-run'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await apply({ nice: { action: 'clear' } });
      const cleared = await driver.exec('work', ['/bin/sh', '-c', '/bin/ps -o ni= -p "$$"']);
      expect(cleared.stdout.trim()).toBe('10');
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
          extensions: { background: { action: 'set', value: true } },
        });
        expect(await driver.exec('work', [probe])).toMatchObject({ exitCode: 0, stdout: '1 15\n' });
        driver = create({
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
        await apply({ extensions: { background: { action: 'clear' } } });
        expect(await driver.exec('work', [probe])).toMatchObject({ exitCode: 0, stdout: '1 15\n' });
        await apply({ extensions: { background: { action: 'set', value: false } } });
        expect(
          await driver.exec('work', [probe], {
            env: { PATH: '/tmp', PERL5OPT: '-MNoSuchModuleForAdmissionTest' },
          }),
        ).toMatchObject({ exitCode: 0, stdout: '0 15\n' });
      },
    );
  });
}
