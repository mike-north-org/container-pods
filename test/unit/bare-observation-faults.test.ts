/** Damaged host output must be refused or reported as unknown, never as a valid observation. */
import { expect, it } from 'vitest';
import { createBareLinuxDriver } from '../../src/bare-driver.js';
import { inspectBareNode } from '../../src/bare/inspect.js';
import type { Exec, ExecRequest, ExecResult } from '../../src/exec.js';
import type { PodInfo } from '../../src/pod-driver.js';

const secret = 'provider-secret-sentinel';
const ok = (stdout: string): ExecResult => ({ exitCode: 0, signal: null, stdout, stderr: '' });
const driverWith = (exec: Exec) =>
  createBareLinuxDriver({ python: '/python', root: '/pods', startFence: () => true, exec });
const settle = async <T>(action: Promise<T>) =>
  action.then(
    (value) => ({ value }),
    (error: unknown) => ({ error: error as Error }),
  );

const state = {
  status: 'running',
  metadata: { owner: secret },
  nice: 4,
  instanceId: 'id',
  creationInstanceId: 'origin',
  processes: [{ pid: 12, pgid: 11, start: '99' }],
};
const inventory = {
  state,
  drain: { status: 'not-drained', pids: [12, 345], uninspectable: 6 },
};

/** Yield every copy of a JSON value with one field deleted or replaced. */
function* damage(value: unknown): Generator<{ path: string; value: unknown }> {
  if (typeof value !== 'object' || value === null) return;
  for (const [key, current] of Object.entries(value)) {
    const edited = (edit: (target: Record<string, unknown>) => void) => {
      const copy = structuredClone(value) as Record<string, unknown>;
      edit(copy);
      return copy;
    };
    yield {
      path: `${key} deleted`,
      value: edited((copy) => {
        // eslint-disable-next-line @typescript-eslint/no-dynamic-delete -- the generator removes each field
        delete copy[key];
      }),
    };
    for (const replacement of [null, true, '', secret, -1, 0, 1.5, 1e300, [], {}, [null]])
      yield {
        path: `${key}=${JSON.stringify(replacement)}`,
        value: edited((copy) => {
          copy[key] = replacement;
        }),
      };
    for (const nested of damage(current))
      yield {
        path: `${key}.${nested.path}`,
        value: edited((copy) => {
          copy[key] = nested.value;
        }),
      };
  }
}

/** Check the public observation independently of the parser that produced it. */
function expectCoherent(pod: PodInfo, context: string) {
  expect(pod.name, context).toBe('work');
  expect(['running', 'stopped'], context).toContain(pod.status);
  expect(
    Object.values(pod.metadata).every((entry) => typeof entry === 'string'),
    context,
  ).toBe(true);
  for (const identity of [pod.instanceId, pod.creationInstanceId])
    if (identity !== undefined) expect(identity, context).toMatch(/./);
  const drain = pod.drain;
  if (!drain) return;
  if (drain.status === 'undetermined') expect(drain.reason, context).toMatch(/./);
  else expect(drain.uninspectable, context).toSatisfy((n) => Number.isSafeInteger(n) && n >= 0);
  if (drain.status === 'not-drained') {
    expect(drain.pids.length, context).toBeGreaterThan(0);
    expect(drain.pids, context).toSatisfy((pids: number[]) =>
      pids.every((pid) => Number.isSafeInteger(pid) && pid > 0),
    );
  }
}

it('refuses every nonempty truncation of an inventory, list or creation reply', async () => {
  const encoded = `${JSON.stringify(inventory)}\n`;
  const complete = await driverWith(() => Promise.resolve(ok(encoded))).get('work');
  expect(complete).toMatchObject({ instanceId: 'id', drain: inventory.drain });
  for (let length = 1; length < encoded.length - 1; length++) {
    const partial = driverWith(() => Promise.resolve(ok(encoded.slice(0, length))));
    const { error } = (await settle(partial.get('work'))) as { error?: Error };
    expect(error?.message, `${String(length)} bytes`).toBe('Invalid provider response');
  }
  const names = '["work","other"]\n';
  for (let length = 0; length < names.length - 1; length++) {
    const calls: ExecRequest[] = [];
    const partial = driverWith((call) => {
      calls.push(call);
      return Promise.resolve(ok(names.slice(0, length)));
    });
    await expect(partial.list(), `${String(length)} bytes`).rejects.toThrow();
    expect(calls).toHaveLength(1);
  }
  const creation = 'undecidable\n';
  for (let length = 1; length < creation.length - 1; length++)
    await expect(
      driverWith(() => Promise.resolve(ok(creation.slice(0, length)))).observeCreation('work'),
    ).rejects.toThrow('Invalid provider response');
});

it('refuses or marks unknown every inventory with a deleted or retyped field', async () => {
  let refused = 0;
  let unknown = 0;
  for (const { path, value } of damage(inventory)) {
    const driver = driverWith(() => Promise.resolve(ok(JSON.stringify(value))));
    const result = await settle(driver.get('work'));
    if ('error' in result) {
      refused++;
      expect(result.error.message, path).not.toContain(secret);
      continue;
    }
    if (!result.value) throw new Error(`absent after ${path}`);
    expectCoherent(result.value, path);
    if (path.startsWith('drain') && result.value.drain?.status === 'undetermined') unknown++;
  }
  expect(refused).toBeGreaterThan(50);
  expect(unknown).toBeGreaterThan(20);
});

it('omits a disk sample unless the whole decimal line was received', async () => {
  for (const reply of ['', '\n', '4', '409', '-1\n', '1.5\n', '1e3\n', 'NaN\n', '4096\n1\n'])
    expect(
      await driverWith(() => Promise.resolve(ok(reply))).samples('work'),
      JSON.stringify(reply),
    ).toEqual({});
  expect(await driverWith(() => Promise.resolve(ok('0\n'))).samples('work')).toEqual({
    diskBytes: { workspace: 0 },
  });
  expect(
    await driverWith(() => Promise.resolve(ok(`${'9'.repeat(20)}\n`))).samples('work'),
  ).toEqual({});
});

/** Reply to admission with stderr built from the nonce that this request supplied. */
function admission(stderr: (nonce: string) => string) {
  return driverWith((call) => {
    const input = Buffer.from(call.stdin ?? '');
    const frame = JSON.parse(input.subarray(4, 4 + input.readUInt32BE()).toString()) as {
      nonce: string;
    };
    const bytes = Buffer.from(stderr(frame.nonce));
    return Promise.resolve({
      ...ok('guest output'),
      stderr: bytes.toString(),
      stdoutBytes: Buffer.from('guest output'),
      stderrBytes: bytes,
    });
  }).exec('work', ['/bin/true']);
}

it('reports a guest result only from its own complete admission trailer', async () => {
  const foreign = '\ncontainer-pods-admission:other-nonce exec\t0\n';
  const own = (nonce: string) => `\ncontainer-pods-admission:${nonce} exec\t137\n`;
  expect(await admission((nonce) => foreign + own(nonce))).toMatchObject({
    exitCode: 137,
    signal: null,
    stdout: 'guest output',
    stderr: foreign,
  });
  const size = own('0'.repeat(36)).length;
  for (let length = 0; length < size; length++)
    await expect(
      admission((nonce) => foreign + own(nonce).slice(0, length)),
      `${String(length)} bytes`,
    ).rejects.toMatchObject({
      name: 'BareAdmissionError',
      message: 'Bare guest admission is indeterminate: work',
      stdout: 'guest output',
    });
  for (const body of ['exec\t', 'exec\t256', 'exec\t-1', 'exec\t1.5', 'exec 0', 'other\t0', '\t0'])
    await expect(
      admission((nonce) => own(nonce).replace('exec\t137', body)),
      JSON.stringify(body),
    ).rejects.toMatchObject({ name: 'BareAdmissionError' });
});

it('keeps the executor rejection behind an indeterminate guest admission', async () => {
  const rejection = new Error(secret);
  await expect(
    driverWith(() => Promise.reject(rejection)).exec('work', ['/bin/true']),
  ).rejects.toMatchObject({
    name: 'BareAdmissionError',
    message: 'Bare guest admission is indeterminate: work',
    cause: { name: 'BareLockError', cause: rejection },
  });
});

it('ignores executor metadata named cause when interpreting admission', async () => {
  const driver = driverWith((call) => {
    const input = Buffer.from(call.stdin ?? '');
    const frame = JSON.parse(input.subarray(4, 4 + input.readUInt32BE()).toString()) as {
      nonce: string;
    };
    const stderr = `\ncontainer-pods-admission:${frame.nonce} exec\t0\n`;
    return Promise.resolve({
      ...ok('guest'),
      cause: 'metadata',
      stdoutBytes: Buffer.from('guest'),
      stderrBytes: Buffer.from(stderr),
      stderr,
    });
  });
  await expect(driver.exec('work', ['/bin/true'])).resolves.toMatchObject({
    stdout: 'guest',
    exitCode: 0,
  });
  const noBytes = driverWith(() => Promise.resolve({ ...ok('guest'), cause: 'metadata' }));
  await expect(noBytes.exec('work', ['/bin/true'])).rejects.toMatchObject({
    name: 'BareExecutorError',
  });
});

it('uses the supervisor record after a refusal-shaped guest record', async () => {
  await expect(
    admission(
      (nonce) =>
        `\ncontainer-pods-admission:${nonce} missing\t\n` +
        `\ncontainer-pods-admission:${nonce} exec\t0\n`,
    ),
  ).resolves.toMatchObject({ exitCode: 0, stdout: 'guest output' });
});

it('recognizes a supervisor trailer sharing the refusal delimiter', async () => {
  await expect(
    admission(
      (nonce) =>
        `\ncontainer-pods-admission:${nonce} invalid-state\t` +
        `\ncontainer-pods-admission:${nonce} exec\t0\n`,
    ),
  ).resolves.toMatchObject({ exitCode: 0, stdout: 'guest output' });
});

const facts = {
  version: '3.12.1',
  supported: true,
  platform: 'linux',
  exists: true,
  directory: true,
  owner: 1000,
  uid: 1000,
};

it('starts no readiness lifecycle from truncated or damaged interpreter facts', async () => {
  const encoded = JSON.stringify(facts);
  const cases = [
    ...Array.from({ length: encoded.length }, (_, length) => ({
      path: `${String(length)} bytes`,
      stdout: encoded.slice(0, length),
    })),
    ...[...damage(facts)]
      // A null owner is the helper's own unknown; numeric IDs and true cannot be judged further.
      .filter(({ path }) => !/^(owner|uid)=(null|-?[\d.e+]+)$|=true$/.test(path))
      .map(({ path, value }) => ({ path, stdout: JSON.stringify(value) })),
  ];
  for (const { path, stdout } of cases) {
    const commands: string[] = [];
    const report = await inspectBareNode({
      python: '/python',
      root: '/pods',
      exec: (call) => {
        commands.push(call.command);
        return Promise.resolve(ok(call.command === '/bin/sh' ? stdout : 'Linux\n'));
      },
    });
    expect(report.ready, path).toMatchObject({ status: 'unknown', value: null });
    expect(commands, path).not.toContain('/python');
  }
});

it('reports a silent operating system probe as unknown', async () => {
  const report = await inspectBareNode({
    python: '/python',
    root: '/pods',
    exec: () => Promise.resolve(ok('')),
  });
  expect(report.os).toEqual({
    status: 'unknown',
    value: null,
    reason: 'Operating system observation unavailable',
  });
});
