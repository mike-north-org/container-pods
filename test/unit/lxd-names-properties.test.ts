/** Unusual names and paths stay data: they never select a path, project, remote, option or other pod. */
import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalExec, type Exec, type ExecRequest } from '../../src/exec.js';
import { isMutationError } from '../../src/mutation-error.js';
import { createLxdDriver } from '../../src/lxd-driver.js';
import { validateNewInstanceName } from '../../src/lxd/name.js';
import { forEachCase, seededCases, type SeededRandom } from '../support/seeded-cases.js';

/** Record requests while returning one fixed successful output. */
function recorder(stdout: string) {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    return Promise.resolve({ exitCode: 0, signal: null, stdout, stderr: '' });
  };
  return { calls, exec };
}

const endpoint = { kind: 'unix', socketPath: '/run/lxd/socket' } as const;

/** Return the failure a caller can inspect beneath any mutation outcome. */
async function refusal(operation: () => Promise<unknown>): Promise<unknown> {
  try {
    await operation();
  } catch (error) {
    return isMutationError(error) && error.cause !== undefined ? error.cause : error;
  }
  return undefined;
}

describe('LXD name properties', () => {
  it('refuses names with syntax meaning before any command runs', async () => {
    const { calls, exec } = recorder('[]');
    const scoped = createLxdDriver({ project: 'default', exec, canStart: () => true });
    const ambient = createLxdDriver({
      connection: { kind: 'ambient-cli' },
      exec,
      canStart: () => true,
    });
    const names = [
      '',
      '.',
      '..',
      '-',
      '--project=other',
      '../ctr-1',
      'ctr-1/state',
      'other:ctr-1',
      'other:',
      'status=running',
      'ctr-1\n',
      'ctr 1',
      'ctr\u00a01',
      'ctr\u20281',
      'ctr\0',
      'ctr\u001b[2J',
    ];
    await forEachCase(names, async (name) => {
      for (const driver of [scoped, ambient]) {
        for (const operation of [
          () => driver.get(name),
          () => driver.listDevices(name),
          () => driver.exec(name, ['true']),
          () => driver.start(name),
          () => driver.forceStop(name),
          () => driver.remove(name),
        ])
          expect(await refusal(operation)).toMatchObject({ message: 'Invalid LXD instance name' });
      }
      for (const operation of [
        () => scoped.samples(name),
        () => scoped.pendingOperations(name),
        () => scoped.getConfiguredEnvironment(name),
        () => scoped.forceRemove(name),
        () => scoped.export(name, '/tmp/archive'),
      ])
        expect(await refusal(operation)).toMatchObject({ message: 'Invalid LXD instance name' });
      expect(calls).toEqual([]);
    });
  });

  it('keeps every accepted name in one path segment and one exact filter', async () => {
    const pieces = ['a', 'B', '7', '-', '.', '..', '%', '%2F', '%2e', '?', '#', '&', ';', '+', '$'];
    pieces.push(
      '(',
      ')',
      '[',
      ']',
      '|',
      '*',
      '^',
      '{2}',
      '\\',
      "'",
      '"',
      '`',
      '_',
      ',',
      'é',
      '名',
      '😀',
    );
    const generate = (random: SeededRandom) =>
      `${random.pick(['c', '9', '%', '.c', '?', 'é'])}${Array.from(
        { length: random.int(random.pick([4, 63])) },
        () => random.pick(pieces),
      ).join('')}`;
    await forEachCase(seededCases(300, generate), async ({ input: name }) => {
      const { calls, exec } = recorder('[]');
      const driver = createLxdDriver({
        project: 'work',
        exec,
        canStart: () => true,
        connection: { remote: 'target', endpoint },
      });

      expect(await driver.get(name)).toBeUndefined();
      const filter = calls[0]?.args?.at(-1) ?? '';
      expect(calls[0]?.args?.slice(-3)).toEqual(['--', 'target:', filter]);
      const pattern = new RegExp(filter, 'u');
      expect(pattern.test(name)).toBe(true);
      for (const other of [`${name}0`, `x${name}`, name.slice(1), name.replace(/[^a-z]/iu, 'x')])
        if (other !== name) expect(pattern.test(other)).toBe(false);

      calls.length = 0;
      await driver.samples(name).catch(() => undefined);
      const operand = calls[0]?.args?.at(-1) ?? '';
      expect(calls[0]?.args?.slice(0, -1)).toEqual(['LXC_ALIASES=1', 'lxc', 'query', '--']);
      expect(operand.startsWith('target:/')).toBe(true);
      // URL parsing removes dot segments, as curl does before sending a request.
      const url = new URL(operand.slice('target:'.length), 'http://lxd');
      expect(url.pathname.split('/').map(decodeURIComponent)).toEqual([
        '',
        '1.0',
        'instances',
        name,
        'state',
      ]);
      expect([...url.searchParams]).toEqual([['project', 'work']]);
      expect(url.hash).toBe('');
    });
  });

  it('creates names up to 63 characters and leaves integers to LXD', () => {
    const accepts = (name: string): boolean => {
      try {
        validateNewInstanceName(name);
        return true;
      } catch {
        return false;
      }
    };
    expect(accepts('a'.repeat(63))).toBe(true);
    expect(accepts('a'.repeat(64))).toBe(false);
    // LXD reserves unsigned 64-bit integers, including those beyond number precision.
    expect(accepts('18446744073709551615')).toBe(false);
    expect(accepts('18446744073709551616')).toBe(true);
    expect(accepts('00000000000000000000000000000001')).toBe(false);
  });
});

describe('LXD archive path properties', () => {
  it('never lets an import archive select a remote', async () => {
    const { calls, exec } = recorder('');
    const options = { project: 'default', exec, canStart: () => true };
    // LXD reads a colon-terminated first operand as a remote and the pod name as the archive.
    expect(
      await refusal(() => createLxdDriver(options).import('/tmp/backup:', 'ctr-1', 'pool-a')),
    ).toMatchObject({ message: 'Invalid archive path or storage pool' });
    expect(calls).toEqual([]);
    await createLxdDriver({ ...options, connection: { remote: 'target', endpoint } }).import(
      '/tmp/backup:',
      'ctr-1',
      'pool-a',
    );
    expect(calls[0]?.args?.slice(-4)).toEqual(['--', 'target:', '/tmp/backup:', 'ctr-1']);
  });

  it('publishes to the literal destination whatever characters its name contains', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'container-pods-test-'));
    try {
      const bin = await mkdtemp(join(directory, 'bin-'));
      await writeFile(join(bin, 'lxc'), '#!/bin/sh\nprintf %s "$6" > "$7"\n', { mode: 0o755 });
      if (process.platform === 'darwin')
        await writeFile(join(bin, 'mv'), '#!/bin/sh\nexec gmv "$@"\n', { mode: 0o755 });
      const local = createLocalExec();
      // A relative destination exercises names that could otherwise be read as options.
      const exec: Exec = (request) =>
        local({
          ...request,
          cwd: directory,
          env: { PATH: `${bin}:${process.env['PATH'] ?? '/usr/bin:/bin'}` },
        });
      const driver = createLxdDriver({ project: 'default', exec, canStart: () => true });
      const archives = [
        '-rf',
        '--help',
        '$(touch injected)',
        '`touch injected`',
        '"; touch injected; "',
        "it's",
        '*',
        'a\\b',
        '100%s',
        'trailing\n',
        ' ',
        '名前😀',
      ];
      await forEachCase(archives, async (archive) => {
        await driver.export('ctr-1', archive);
        expect(await readFile(join(directory, archive), 'utf8')).toBe('ctr-1');
      });
      const produced = (await readdir(directory)).filter((entry) => !entry.startsWith('bin-'));
      expect(produced.sort()).toEqual([...archives].sort());
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
