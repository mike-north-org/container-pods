/** Stop or fail the real node helper at every filesystem step, then judge what a fresh driver sees. */
import {
  chmod,
  cp,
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
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBareLinuxDriver, createBareMacosDriver } from '../../src/bare-driver.js';
import type { BareDriver } from '../../src/bare-driver.js';
import { createLocalExec, type Exec, type ExecRequest } from '../../src/exec.js';
import { isMutationError } from '../../src/mutation-error.js';
import type { PodInfo } from '../../src/pod-driver.js';
import { parseApplyRequest } from '../../src/settings.js';
import { injectBareSource } from '../support/bare-injection.js';
import { bareTestPython } from '../support/bare-python.js';

/** How the helper is disturbed at its selected filesystem step. */
type Fault = 'kill' | 'error' | 'full';

const host = createLocalExec();

/**
 * Run a management helper. Conformance covers the macOS process scan, which
 * takes too long to repeat for every step here and has no effect on the disk.
 */
const local: Exec = (request) => {
  const boundary = '\ndef observe_drain(state, workspace=None):';
  return host(
    injectBareSource(
      request,
      boundary,
      '\nmacos_workspace_processes = lambda workspace: set()\n' + boundary,
    ),
  );
};
const create = process.platform === 'darwin' ? createBareMacosDriver : createBareLinuxDriver;

/**
 * Number each call that changes the filesystem, and disturb the selected one
 * before it takes effect. Stopping before every call visits every state that
 * lies between two changes. 'full' refuses that call and all later ones that need space.
 */
function prelude(fault: Fault, step: number, fired: string): string {
  return String.raw`
import builtins
import os
def install_faults(fault, selected, fired):
    import errno
    real_open, seen = os.open, [0]
    def visit(grows):
        seen[0] += 1
        if seen[0] == selected or (fault == 'full' and seen[0] > selected and grows):
            os.close(real_open(fired, os.O_WRONLY | os.O_CREAT, 0o600))
            if fault == 'kill':
                os.kill(os.getpid(), 9)
            code = errno.ENOSPC if fault == 'full' else errno.EACCES
            if fault == 'error' or grows:
                raise OSError(code, os.strerror(code))
    def numbered(call, grows=False, changes=lambda *args: True):
        def replacement(*args, **options):
            if changes(*args):
                visit(grows)
            return call(*args, **options)
        return replacement
    writes = lambda *args: len(args) > 1 and isinstance(args[1], str) and 'w' in args[1]
    for change in ('rename', 'replace', 'unlink', 'rmdir', 'utime'):
        setattr(os, change, numbered(getattr(os, change)))
    for change in ('mkdir', 'symlink', 'link'):
        setattr(os, change, numbered(getattr(os, change), True))
    chmod = numbered(os.chmod)
    if os.chmod in os.supports_follow_symlinks:
        os.supports_follow_symlinks.add(chmod)
    os.chmod = chmod
    os.open = numbered(os.open, True, lambda path, flags, *rest: flags & os.O_CREAT)
    os.fdopen = numbered(os.fdopen, True, writes)
    real_file = numbered(builtins.open, True, writes)
    def open_file(*args, **options):
        stream = real_file(*args, **options)
        if writes(*args):
            # The file now exists without the data its writer is about to add.
            visit(True)
        return stream
    builtins.open = open_file
    return numbered
numbered = install_faults(${JSON.stringify(fault)}, ${step}, ${JSON.stringify(fired)})
`;
}

/** Install the numbered calls, including the native rename that publishes a pod. */
function disturb(request: ExecRequest, fault: Fault, step: number, fired: string): ExecRequest {
  const boundary = '\nimport json\nimport os\n';
  const publication = '\ndef staged_operation():';
  return injectBareSource(
    injectBareSource(request, boundary, prelude(fault, step, fired) + boundary),
    publication,
    '\npublish_pod = numbered(publish_pod)\n' + publication,
  );
}

/** Whether an entry exists, without following a link. */
async function exists(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    () => false,
  );
}

/** Describe every entry under a path by name, type, mode and contents. */
async function tree(path: string, prefix = '.'): Promise<string[]> {
  const info = await lstat(path);
  if (info.isSymbolicLink()) return [`${prefix} -> ${await readlink(path)}`];
  const mode = (info.mode & 0o777).toString(8);
  if (!info.isDirectory()) return [`${prefix} ${mode} ${await readFile(path, 'utf8')}`];
  const entries = [`${prefix} ${mode}`];
  for (const child of (await readdir(path)).sort())
    entries.push(...(await tree(join(path, child), `${prefix}/${child}`)));
  return entries;
}

/** One private copy of the fixture and the drivers that act on it. */
interface Place {
  readonly directory: string;
  readonly root: string;
  readonly image: string;
  readonly archive: string;
  /** An undisturbed driver, as a restarted caller would create. */
  readonly fresh: BareDriver;
}

/** A mutation under test and the only states it may leave after recovery. */
interface Case {
  readonly label: string;
  /** Helper operation to disturb; other helper calls run normally. */
  readonly operation: string;
  /** Whether a pod called work exists beforehand. */
  readonly existing: 'stopped' | 'running' | undefined;
  readonly run: (driver: BareDriver, place: Place) => Promise<unknown>;
  /** Require the observed state to be wholly the old one or the new one, then report which. */
  readonly settled: (pod: PodInfo | undefined, place: Place) => Promise<'before' | 'after'>;
}

describe.skipIf(!['darwin', 'linux'].includes(process.platform))('bare helper faults', () => {
  let base: string;
  let pristine: string;
  let python: string;
  let imageTree: string[];
  let identity: string;

  /** Bind an undisturbed or supplied executor to one root. */
  function driverFor(root: string, exec = local): BareDriver {
    return create({ exec, python, root, startFence: () => true });
  }

  /** Give a disturbed operation state that no other step shares. */
  async function place(existing: Case['existing']): Promise<Place> {
    const directory = await mkdtemp(join(base, "case ' \n"));
    await cp(join(pristine, 'image'), join(directory, 'image'), {
      recursive: true,
      verbatimSymlinks: true,
    });
    await cp(join(pristine, 'outside'), join(directory, 'outside'), { recursive: true });
    const root = join(directory, 'pods');
    await mkdir(root);
    await mkdir(join(directory, 'archives'));
    for (const name of existing ? ['other', existing] : ['other'])
      await cp(join(pristine, 'pods', name), join(root, name === existing ? 'work' : name), {
        recursive: true,
        verbatimSymlinks: true,
      });
    const archive = join(directory, 'archives', '-saved "é".tar');
    return {
      directory,
      root,
      archive,
      image: join(directory, 'image'),
      fresh: driverFor(root),
    };
  }

  beforeAll(async () => {
    python = bareTestPython();
    base = await mkdtemp(join(tmpdir(), 'bare faults '));
    pristine = join(base, 'pristine');
    const image = join(pristine, 'image');
    await mkdir(join(pristine, 'pods'), { recursive: true });
    await mkdir(join(pristine, 'outside'));
    await writeFile(join(pristine, 'outside', 'keep'), 'outside');
    await mkdir(join(image, '-rf "dir"\n'), { recursive: true });
    await writeFile(join(image, '-rf "dir"\n', "é'\n"), 'nested');
    await writeFile(join(image, 'run'), 'program');
    await chmod(join(image, 'run'), 0o755);
    await symlink('../../../outside', join(image, 'link'));
    imageTree = await tree(image);
    const driver = driverFor(join(pristine, 'pods'));
    await driver.create(image, 'other', { metadata: { owner: 'other' } });
    await driver.create(image, 'stopped', { metadata: { owner: 'mine' } });
    await driver.launch(image, 'running', { metadata: { owner: 'mine' } });
    await driver.export('stopped', join(pristine, 'saved.tar'));
    identity = (await driver.get('stopped'))?.instanceId ?? '';
    expect(identity).not.toBe('');
  }, 60_000);

  afterAll(async () => {
    await rm(base, { recursive: true, force: true });
  });

  /** A visible pod must hold the entire workspace it was created or restored with. */
  async function complete(at: Place, name = 'work'): Promise<void> {
    expect(await tree(join(at.root, name, 'workspace'))).toEqual(imageTree);
  }

  /** Creation and import either publish everything or leave the name free. */
  async function published(pod: PodInfo | undefined, at: Place): Promise<'before' | 'after'> {
    if (!pod) return 'before';
    expect(pod).toMatchObject({
      metadata: { owner: 'mine' },
      instanceId: expect.any(String) as string,
    });
    await complete(at);
    return 'after';
  }

  /** Removal either has not begun or leaves nothing that can pass for the pod. */
  async function removed(pod: PodInfo | undefined, at: Place): Promise<'before' | 'after'> {
    if (!pod) return 'after';
    expect(pod.instanceId).toBeTruthy();
    await complete(at);
    return 'before';
  }

  /** Compare one changed field while everything else in the pod stays intact. */
  function changed(field: (pod: PodInfo, at: Place) => unknown, before: unknown, after: unknown) {
    return async (pod: PodInfo | undefined, at: Place): Promise<'before' | 'after'> => {
      expect(pod).toMatchObject({
        metadata: { owner: 'mine' },
        instanceId: expect.any(String) as string,
      });
      await complete(at);
      const actual = await field(pod as PodInfo, at);
      expect([before, after]).toContain(actual);
      return actual === after ? 'after' : 'before';
    };
  }

  const cases: Case[] = [
    {
      label: 'create',
      operation: 'create',
      existing: undefined,
      run: (driver, at) => driver.create(at.image, 'work', { metadata: { owner: 'mine' } }),
      settled: published,
    },
    ...['prepare-import', 'finish-import'].map((operation): Case => ({
      label: operation,
      operation,
      existing: undefined,
      run: (driver, at) => driver.import(join(pristine, 'saved.tar'), 'work', at.root),
      settled: published,
    })),
    {
      label: 'remove',
      operation: 'remove',
      existing: 'stopped',
      run: (driver) => driver.remove('work', { expectedInstanceId: identity }),
      settled: removed,
    },
    {
      label: 'forceRemove',
      operation: 'remove',
      existing: 'running',
      run: (driver) => driver.forceRemove('work'),
      settled: removed,
    },
    {
      label: 'export',
      operation: 'export',
      existing: 'stopped',
      run: async (driver, at) => {
        await writeFile(at.archive, 'previous archive');
        await driver.export('work', at.archive);
      },
      settled: async (pod, at) => {
        expect(pod?.instanceId).toBe(identity);
        await complete(at);
        if ((await readFile(at.archive, 'utf8')) === 'previous archive') return 'before';
        await at.fresh.import(at.archive, 'restored', at.root);
        await complete(at, 'restored');
        await at.fresh.remove('restored');
        return 'after';
      },
    },
    {
      label: 'apply',
      operation: 'setting',
      existing: 'stopped',
      run: async (driver) => {
        const request = parseApplyRequest({ nice: { action: 'set', value: 7 } });
        if (!request.ok) throw new Error(request.error);
        await driver.apply('work', request.value);
      },
      settled: changed(
        async (_pod, at) =>
          (
            JSON.parse(await readFile(join(at.root, 'work', 'state.json'), 'utf8')) as {
              nice?: number;
            }
          ).nice,
        undefined,
        7,
      ),
    },
    {
      label: 'forceStop',
      operation: 'stop',
      existing: 'running',
      run: (driver) => driver.forceStop('work'),
      settled: changed((pod) => pod.status, 'running', 'stopped'),
    },
  ];

  /** Disturb one step, recover as an operator would, and judge the result. */
  async function trial(test: Case, fault: Fault, step: number): Promise<boolean> {
    const at = await place(test.existing);
    const neighbour = await tree(join(at.root, 'other'));
    const fired = join(at.directory, 'fired');
    const disturbed = driverFor(at.root, (request) =>
      local(request.args?.[5] === test.operation ? disturb(request, fault, step, fired) : request),
    );
    const failure: unknown = await test.run(disturbed, at).then(
      () => undefined,
      (error: unknown) => error,
    );
    const reached = await exists(fired);
    if (!reached) expect(failure).toBeUndefined();
    // A helper that dies after acknowledging publication has done what was asked.
    if (failure !== undefined && fault === 'kill')
      expect(failure).toMatchObject({ outcome: 'indeterminate' });

    // The documented recovery: a dead holder's lock is removed after checking it is gone.
    const lock = join(at.root, '.container-pods-work.lock');
    if (await exists(lock)) {
      expect(reached).toBe(true);
      if (failure !== undefined && fault !== 'kill')
        expect(failure).toMatchObject({ name: 'BareLockError', path: lock });
      await rm(lock);
    }

    // Naming the pod recovers it; an inventory then shows the same pod and the neighbour.
    const pod = await at.fresh.get('work');
    const pods = await at.fresh.list();
    // Drain counts every uninspectable process on the host, so it can differ between two calls.
    const lasting = (item: PodInfo | undefined) => item && { ...item, drain: undefined };
    expect(lasting(pods.find(({ name }) => name === 'work'))).toEqual(lasting(pod));
    expect(pods).toHaveLength(pod ? 2 : 1);
    const state = await test.settled(pod, at);
    if (failure === undefined) expect(state).toBe('after');
    else {
      if (!isMutationError(failure)) throw new Error('Unclassified failure', { cause: failure });
      if (failure.outcome !== 'indeterminate') expect(state).toBe('before');
    }

    // Whatever happened, the caller can still finish what it asked for.
    if (state === 'before') {
      await test.run(at.fresh, at);
      expect(await test.settled(await at.fresh.get('work'), at)).toBe('after');
    }
    if (await exists(join(at.root, 'work'))) await at.fresh.forceRemove('work');

    // Only a stage or receipt that never took effect may outlive recovery, without pod data.
    for (const parent of [at.root, join(at.directory, 'archives')])
      for (const name of await readdir(parent)) {
        if (name === 'other' || join(parent, name) === at.archive) continue;
        expect(name).toMatch(
          /^\.container-pods-work\.(stage-tmp|(create|import|export)-[0-9a-f-]{36}|retired-[0-9a-f-]{36}\.receipt-tmp)$/,
        );
        const leftovers = (await tree(join(parent, name))).join('\n');
        expect(leftovers).not.toMatch(/workspace|nested|program/);
      }
    expect(await tree(join(at.root, 'other'))).toEqual(neighbour);
    expect(await tree(join(at.directory, 'outside'))).toEqual(
      await tree(join(pristine, 'outside')),
    );
    expect(await tree(at.image)).toEqual(imageTree);
    await rm(at.directory, { recursive: true, force: true });
    return reached;
  }

  /** Kill a helper at the first step from which the wanted control file is on disk. */
  async function interrupted(label: string, wanted: RegExp): Promise<Place & { file: string }> {
    const test = cases.find((item) => item.label === label);
    if (!test) throw new Error('Unknown case: ' + label);
    for (let step = 2; step < 60; step++) {
      const at = await place(test.existing);
      const driver = driverFor(at.root, (request) =>
        local(disturb(request, 'kill', step, join(at.directory, 'fired'))),
      );
      await expect(test.run(driver, at)).rejects.toMatchObject({ outcome: 'indeterminate' });
      const file = (await readdir(at.root, { recursive: true })).find((name) => wanted.test(name));
      if (!file || (await readFile(join(at.root, file), 'utf8')) === '') continue;
      await rm(join(at.root, '.container-pods-work.lock'));
      return { ...at, file: join(at.root, file) };
    }
    throw new Error('Control file never appeared: ' + String(wanted));
  }

  /** Cover consecutive steps until the operation finishes before reaching the next one. */
  async function sweep(test: Case, fault: Fault): Promise<number> {
    let next = 1;
    let steps = 0;
    let finished = false;
    const problems: string[] = [];
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        while (!finished) {
          const step = next++;
          try {
            if (await trial(test, fault, step)) steps = Math.max(steps, step);
            else finished = true;
          } catch (error) {
            problems.push(`${test.label} ${fault} at step ${String(step)}: ${String(error)}`);
            if (step > 200) finished = true;
          }
        }
      }),
    );
    expect(problems.sort()).toEqual([]);
    return steps;
  }

  it.each(cases)(
    'leaves $label whole and recoverable when the helper dies at any step',
    { timeout: 240_000 },
    async (test) => {
      expect(await sweep(test, 'kill')).toBeGreaterThan(4);
    },
  );

  it.each(cases)(
    'reports $label truthfully when any one step is denied',
    { timeout: 240_000 },
    async (test) => {
      expect(await sweep(test, 'error')).toBeGreaterThan(4);
    },
  );

  it.each(cases.filter(({ label }) => ['create', 'prepare-import', 'export'].includes(label)))(
    'reports $label truthfully when the disk fills at any step',
    { timeout: 240_000 },
    async (test) => {
      expect(await sweep(test, 'full')).toBeGreaterThan(4);
    },
  );

  it.each([
    { label: 'create', wanted: /\.stage$/, recovered: undefined },
    {
      label: 'create',
      wanted: /^\.container-pods-work\.create-[^/]+\/owner$/,
      recovered: undefined,
    },
    { label: 'remove', wanted: /\.remove-journal$/, recovered: 'work' },
    { label: 'forceRemove', wanted: /\.receipt$/, recovered: undefined },
  ])(
    'touches nothing on the word of a torn $wanted record',
    { timeout: 120_000 },
    async ({ label, wanted, recovered }) => {
      const at = await interrupted(label, wanted);
      // The owner record precedes the journal that gives it meaning.
      const journal = label === 'create' ? join(at.root, '.container-pods-work.stage') : at.file;
      if (!(await exists(journal))) {
        const token = at.file.slice(-'/owner'.length - 36, -'/owner'.length);
        const record = { pod: 'work', operation: 'create', target: null, token };
        await writeFile(journal, JSON.stringify(record));
      }
      const whole = await readFile(at.file, 'utf8');
      for (const length of [0, 1, whole.length >> 1, whole.length - 1]) {
        await writeFile(at.file, whole.slice(0, length));
        const before = await tree(at.root);
        await expect(at.fresh.get('work')).rejects.toMatchObject({ name: 'BareJournalError' });
        await expect(at.fresh.forceRemove('work')).rejects.toMatchObject({
          name: 'BareJournalError',
        });
        expect(await tree(at.root)).toEqual(before);
      }
      await writeFile(at.file, whole);
      expect((await at.fresh.get('work'))?.name).toBe(recovered);
      if (recovered) await complete(at);
      expect((await readdir(at.root)).sort()).toEqual(recovered ? ['other', recovered] : ['other']);
    },
  );

  it(
    'finishes an interrupted fenced removal for its incarnation only',
    { timeout: 240_000 },
    async () => {
      let retired = 0;
      for (let step = 1; ; step++) {
        const at = await place('running');
        const instanceId = (await at.fresh.get('work'))?.instanceId;
        if (!instanceId) throw new Error('Missing identity');
        const fenced = { expectedInstanceId: instanceId };
        const fired = join(at.directory, 'fired');
        const driver = driverFor(at.root, (request) =>
          local(request.args?.[5] === 'remove' ? disturb(request, 'kill', step, fired) : request),
        );
        await driver.forceRemove('work', fenced).catch(() => undefined);
        if (!(await exists(fired))) break;
        await rm(join(at.root, '.container-pods-work.lock'), { force: true });
        const names = await readdir(at.root);
        const committed = names.some((name) => name.endsWith('.receipt'));
        if (committed) {
          retired++;
          // Removal is decided, so nothing may vouch for the pod while its slot remains.
          expect(await at.fresh.observeCreation('work')).toBe(
            names.includes('work') ? 'undecidable' : undefined,
          );
        }
        if (committed || names.includes('work')) {
          await expect(
            at.fresh.forceRemove('work', { expectedInstanceId: 'different' }),
          ).rejects.toMatchObject({ name: 'PodReplacedError', actualInstanceId: instanceId });
          await at.fresh.forceRemove('work', fenced);
        }
        expect(await at.fresh.get('work')).toBeUndefined();
        await rm(at.directory, { recursive: true, force: true });
      }
      expect(retired).toBeGreaterThan(4);
    },
  );

  it(
    'neither reports nor changes a pod whose state record is torn',
    { timeout: 60_000 },
    async () => {
      const at = await place('stopped');
      const file = join(at.root, 'work', 'state.json');
      const whole = await readFile(file, 'utf8');
      for (const length of [0, 1, whole.length >> 1, whole.length - 1]) {
        await writeFile(file, whole.slice(0, length));
        const before = await tree(at.root);
        await expect(at.fresh.get('work')).rejects.toThrow();
        await expect(at.fresh.start('work')).rejects.toThrow();
        await expect(at.fresh.setMetadata('work', { owner: 'new' })).rejects.toThrow();
        await expect(at.fresh.export('work', at.archive)).rejects.toThrow();
        await expect(at.fresh.remove('work')).rejects.toThrow();
        expect(await tree(at.root)).toEqual(before);
        expect(await exists(at.archive)).toBe(false);
      }
      await writeFile(file, whole);
      expect(await at.fresh.get('work')).toMatchObject({ instanceId: identity });
    },
  );

  it.each(['remove', 'forceRemove'] as const)(
    'does not turn a retried %s against the pod that reused the name',
    { timeout: 60_000 },
    async (label) => {
      const at = await interrupted(label, /\.receipt$/);
      await at.fresh.create(at.image, 'work', { metadata: { owner: 'mine' } });
      const replacement = await at.fresh.get('work');
      expect(replacement?.instanceId).not.toBe(identity);
      await expect(at.fresh[label]('work', { expectedInstanceId: identity })).rejects.toMatchObject(
        { name: 'PodReplacedError' },
      );
      expect(await at.fresh.get('work')).toEqual(replacement);
      await complete(at);
    },
  );

  it(
    'finishes an interrupted forced removal only for the identity it was given',
    { timeout: 60_000 },
    async () => {
      const at = await interrupted('forceRemove', /\.receipt$/);
      const { instanceId } = JSON.parse(
        await readFile(join(at.root, 'work', 'state.json'), 'utf8'),
      ) as { instanceId: string };
      const before = await tree(at.root);
      await expect(
        at.fresh.forceRemove('work', { expectedInstanceId: identity }),
      ).rejects.toMatchObject({ name: 'PodReplacedError', actualInstanceId: instanceId });
      expect(await tree(at.root)).toEqual(before);
      await at.fresh.forceRemove('work', { expectedInstanceId: instanceId });
      expect(await readdir(at.root)).toEqual(['other']);
    },
  );

  it('lets one of several simultaneous creators and removers win', async () => {
    const at = await place(undefined);
    const claims = ['a', 'b', 'c', 'd'];
    const created = await Promise.allSettled(
      claims.map((claim) =>
        driverFor(at.root).create(at.image, 'work', { metadata: { owner: 'mine', claim } }),
      ),
    );
    const winners = claims.filter((_, index) => created[index]?.status === 'fulfilled');
    expect(winners).toHaveLength(1);
    const pod = await at.fresh.get('work');
    expect(pod?.metadata).toEqual({ owner: 'mine', claim: winners[0] });
    await complete(at);
    const removals = await Promise.allSettled(
      claims.map(() =>
        driverFor(at.root).remove('work', { expectedInstanceId: pod?.instanceId ?? '' }),
      ),
    );
    expect(removals.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    expect(await readdir(at.root)).toEqual(['other']);
  });

  it.each([
    ['disappears', 'os.unlink(image)'],
    ['becomes a pipe', 'os.unlink(image); os.mkfifo(image)'],
  ])('publishes nothing when an image file %s during the copy', async (_change, statement) => {
    const at = await place(undefined);
    const boundary = '        shutil.copyfile(image, workspace)';
    const racing = driverFor(at.root, (request) =>
      local(injectBareSource(request, boundary, `        ${statement}\n${boundary}`)),
    );
    await expect(racing.create(at.image, 'work')).rejects.toMatchObject({
      outcome: expect.stringMatching(/^(failed|indeterminate)$/) as string,
    });
    expect(await readdir(at.root)).toEqual(['other']);
    expect(await at.fresh.get('work')).toBeUndefined();
  });

  it.skipIf(process.getuid?.() === 0)(
    'publishes nothing from an image it cannot fully read',
    async () => {
      const at = await place(undefined);
      await chmod(join(at.image, 'run'), 0o000);
      await expect(at.fresh.create(at.image, 'work')).rejects.toThrow();
      expect(await readdir(at.root)).toEqual(['other']);
      await chmod(join(at.image, 'run'), 0o755);
      await at.fresh.create(at.image, 'work');
      await complete(at);
    },
  );

  it(
    'refuses an otherwise valid archive for one entry that reaches outside the pod',
    { timeout: 60_000 },
    async () => {
      const at = await place(undefined);
      const outside = join(at.directory, 'outside', 'keep');
      // Each archive differs from the accepted one only by its last entry.
      const script = String.raw`
import io, sys, tarfile
directory, outside = sys.argv[1:]
hostile = {
    'accepted': ('workspace/file', tarfile.REGTYPE, ''),
    'absolute': (outside, tarfile.REGTYPE, ''),
    'parent': ('workspace/../../../outside/keep', tarfile.REGTYPE, ''),
    'sibling': ('other/state.json', tarfile.REGTYPE, ''),
    'through-link': ('workspace/link/keep', tarfile.REGTYPE, ''),
    'hard-link': ('workspace/file', tarfile.LNKTYPE, outside),
    'hard-link-parent': ('workspace/file', tarfile.LNKTYPE, 'workspace/../../../outside/keep'),
    'hard-link-state': ('workspace/file', tarfile.LNKTYPE, 'state.json'),
    'character-device': ('workspace/file', tarfile.CHRTYPE, ''),
    'block-device': ('workspace/file', tarfile.BLKTYPE, ''),
}
for label, (name, kind, link) in hostile.items():
    with tarfile.open(directory + '/' + label + '.tar', 'w', format=tarfile.USTAR_FORMAT) as archive:
        def add(name, kind, link='', data=b''):
            member = tarfile.TarInfo(name)
            member.type, member.linkname, member.size = kind, link, len(data)
            member.mode = 0o755
            archive.addfile(member, io.BytesIO(data))
        add('workspace', tarfile.DIRTYPE)
        add('state.json', tarfile.REGTYPE, data=b'{"status":"stopped","metadata":{}}')
        add('workspace/link', tarfile.SYMTYPE, '../../../outside')
        add(name, kind, link, b'hostile' if kind == tarfile.REGTYPE else b'')
`;
      const archives = join(at.directory, 'archives');
      expect(
        await host({ command: python, args: ['-I', '-c', script, archives, outside] }),
      ).toMatchObject({ exitCode: 0 });
      const names = (await readdir(archives)).filter((name) => name !== 'accepted.tar');
      expect(names).toHaveLength(9);
      const before = await tree(at.root);
      for (const name of names) {
        await expect(
          at.fresh.import(join(archives, name), 'work', at.root),
          name,
        ).rejects.toThrow();
        expect(await tree(at.root)).toEqual(before);
        expect(await readFile(outside, 'utf8')).toBe('outside');
      }
      await at.fresh.import(join(archives, 'accepted.tar'), 'work', at.root);
      expect(await readFile(join(at.root, 'work', 'workspace', 'file'), 'utf8')).toBe('hostile');
      await at.fresh.forceRemove('work');
      expect(await tree(join(at.directory, 'outside'))).toEqual(
        await tree(join(pristine, 'outside')),
      );
    },
  );
});
