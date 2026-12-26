/** Verify the guest supervisor against Linux files and the CI LXD daemon. */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createLocalExec, createLxdDriver, updateGuest } from '../../src/index.js';
import { guestUpdateSource } from '../../src/lxd/guest-update-source.js';
import { stream } from '../stream-transport.js';
import { guestUpdateLatch } from '../support/guest-update.js';

const driver = createLxdDriver({
  exec: createLocalExec(),
  streamingExec: stream,
  project: 'default',
  canStart: () => true,
});
const name = `ctp-update-${randomBytes(4).toString('hex')}`;
const directory = '/root/guest-update';
const lock = `${directory}/lock`;
const root = { uid: 0, gid: 0, supplementaryGroups: [] };
const image = process.env.CONTAINER_PODS_TEST_IMAGE ?? 'ubuntu:24.04';
let expectedInstanceId: string;

beforeAll(async () => {
  await driver.launch(image, name);
  const instance = await driver.requireInstance(name);
  if (!instance.instanceId) throw new Error('Missing instance ID');
  expectedInstanceId = instance.instanceId;
  await checked(['mkdir', '-m', '0700', directory]);
  await checked(['python3', '--version']);
});
afterAll(async () => {
  if (await driver.get(name)) await driver.forceRemove(name);
});

/** Treat errors from independent guest observations as fixture failures. */
async function checked(argv: readonly string[]) {
  const result = await driver.exec(name, argv);
  expect(result.exitCode, result.stderr).toBe(0);
  return result.stdout;
}

const install = (path: string, bytes: Uint8Array) =>
  ({ kind: 'install-file', path, bytes, mode: 0o644, uid: 0, gid: 0 }) as const;

it('reacquires a lock after a timed-out step', async () => {
  const command = {
    kind: 'run',
    argv: ['/bin/sleep', '10'],
    as: root,
    cwd: '/',
    output: 'buffered',
    timeoutSeconds: 0.2,
  } as const;
  const locked = {
    kind: 'locked',
    path: lock,
    createMode: 0o600,
    waitSeconds: 0,
    steps: [command],
  } as const;
  expect(await updateGuest(driver, name, { expectedInstanceId, steps: [locked] })).toMatchObject({
    status: 'indeterminate',
    steps: [{ status: 'indeterminate' }],
  });
  expect(
    await updateGuest(driver, name, {
      expectedInstanceId,
      steps: [{ ...locked, steps: [{ ...command, argv: ['/bin/true'], timeoutSeconds: 2 }] }],
    }),
  ).toMatchObject({ status: 'completed', steps: [{ status: 'completed' }] });
});

it('checks CAS and ownership, rejects symlinks, and publishes whole files to a concurrent reader', async () => {
  const path = `${directory}/data`;
  const old = Buffer.alloc(128 * 1024, 65);
  const next = Buffer.alloc(old.length, 66);
  const original = { ...install(path, old), mode: 0o640, uid: 1234, gid: 1235 };
  const apply = (...steps: Parameters<typeof updateGuest>[2]['steps']) =>
    updateGuest(driver, name, { expectedInstanceId, steps });
  expect(await apply(original, original)).toMatchObject({
    status: 'completed',
    steps: [{ status: 'changed' }, { status: 'already-satisfied' }],
  });
  expect(await checked(['stat', '-c', '%a %u %g', path])).toBe('640 1234 1235\n');
  const changedMode = { ...original, mode: 0o600, expected: { bytes: old } };
  expect(await apply(changedMode, changedMode)).toMatchObject({
    status: 'completed',
    steps: [{ status: 'changed' }, { status: 'already-satisfied' }],
  });
  expect(await checked(['stat', '-c', '%a %u %g', path])).toBe('600 1234 1235\n');
  expect(await apply({ ...install(path, next), expected: { absent: true } })).toMatchObject({
    status: 'partial',
    steps: [{ status: 'precondition-failed' }],
  });
  expect(await apply({ ...install(path, next), expected: { bytes: next } })).toMatchObject({
    status: 'partial',
    steps: [{ status: 'precondition-failed' }],
  });
  await checked(['ln', '-s', path, `${directory}/link`]);
  expect(await apply(install(`${directory}/link`, next))).toMatchObject({
    status: 'partial',
    steps: [{ status: 'failed' }],
  });
  await checked(['ln', '-s', directory, `${directory}/dir-link`]);
  expect(await apply(install(`${directory}/dir-link/data`, next))).toMatchObject({
    status: 'partial',
    steps: [{ status: 'failed' }],
  });

  // Hold the original inode open across publication and avoid read-ahead.
  const release = `${directory}/reader-release`;
  const gate = guestUpdateLatch();
  const reader = driver.execStream(
    name,
    [
      'python3',
      '-u',
      '-c',
      `
from pathlib import Path
from time import monotonic, sleep
import sys
p, release = map(Path, sys.argv[1:])
with p.open('rb', buffering=0) as original:
    assert original.read(65536) == b'A' * 65536
    print('ready')
    end = monotonic() + 30
    while not release.exists():
        assert monotonic() < end, 'release gate timed out'
        sleep(0.02)
    assert original.read() == b'A' * 65536, 'old descriptor observed an in-place rewrite'
assert p.read_bytes() == b'B' * 131072, 'fresh open did not observe the replacement'
`,
      path,
      release,
    ],
    { signal: AbortSignal.timeout(35000) },
    (channel) => {
      if (channel === 'stdout') gate.resolve();
    },
  );
  try {
    await Promise.race([
      gate.promise,
      reader.then(() => {
        throw new Error('Reader exited before readiness');
      }),
    ]);
    expect(await apply({ ...install(path, next), expected: { bytes: old } })).toMatchObject({
      status: 'completed',
      steps: [{ status: 'changed' }],
    });
  } finally {
    await checked(['touch', release]);
    expect((await reader).exitCode).toBe(0);
  }
});

it('acknowledges a real rename when staging cleanup fails', async () => {
  const path = `${directory}/cleanup-published`;
  const skipped = `${directory}/cleanup-skipped`;
  await checked(['touch', path]);
  const localExec = createLocalExec();
  const fault = `
import errno
import os

real_rmdir = os.rmdir
def fail_stage_cleanup(path, *, dir_fd=None):
    if path.startswith('.container-pods-'):
        raise OSError(errno.EIO, 'injected staging cleanup failure')
    return real_rmdir(path, dir_fd=dir_fd)
os.rmdir = fail_stage_cleanup
os.supports_dir_fd.add(fail_stage_cleanup)
`;
  const faultDriver = createLxdDriver({
    project: 'default',
    canStart: () => false,
    exec: (request) =>
      localExec({
        ...request,
        ...(request.args
          ? { args: request.args.map((arg) => (arg === guestUpdateSource ? fault + arg : arg)) }
          : {}),
      }),
  });
  expect(
    await updateGuest(faultDriver, name, {
      expectedInstanceId,
      steps: [
        { ...install(path, Buffer.from('published')), mode: 0o640 },
        install(skipped, Buffer.of(1)),
      ],
    }),
  ).toMatchObject({
    status: 'partial',
    steps: [
      {
        status: 'changed-with-cleanup-failure',
        reason: 'Guest step failed',
        providerDiagnostic: 'Guest file was published but staging cleanup failed',
      },
      { status: 'skipped' },
    ],
  });
  expect(await checked(['cat', path])).toBe('published');
  expect(await checked(['stat', '-c', '%a %u %g', path])).toBe('640 0 0\n');
  await checked(['test', '!', '-e', skipped]);
});

it('streams original bytes before exit and holds a lock against an independent process', async () => {
  const release = `${directory}/stream-release`;
  const bytes = Uint8Array.of(0, 255, 13, 10);
  const gate = guestUpdateLatch();
  const output: number[] = [];
  const result = updateGuest(driver, name, {
    expectedInstanceId,
    signal: AbortSignal.timeout(35000),
    steps: [
      {
        kind: 'locked',
        path: lock,
        waitSeconds: 0,
        createMode: 0o600,
        steps: [
          {
            kind: 'run',
            as: root,
            cwd: directory,
            output: 'stream',
            stdin: bytes,
            argv: [
              '/bin/sh',
              '-c',
              'for fd in /proc/self/fd/*; do test "$(readlink "$fd")" != "$2" || exit 9; done; cat; n=0; until test -f "$1"; do n=$((n+1)); test "$n" -lt 300 || exit 8; sleep .1; done',
              'wait',
              release,
              lock,
            ],
          },
        ],
      },
    ],
    onOutput: ({ step, channel, bytes }) => {
      expect(step).toEqual([0, 0]);
      expect(channel).toBe('stdout');
      output.push(...bytes);
      if (output.length === 4) gate.resolve();
    },
  });
  try {
    await Promise.race([
      gate.promise,
      result.then(() => {
        throw new Error('Guest exited before streaming');
      }),
    ]);
    expect(output).toEqual([...bytes]);
    expect((await driver.exec(name, ['flock', '-n', '-E', '42', lock, 'true'])).exitCode).toBe(42);
    expect(await checked(['stat', '-c', '%a', lock])).toBe('600\n');
  } finally {
    await checked(['touch', release]);
    expect(await result).toMatchObject({ status: 'completed' });
  }
  await checked(['flock', '-n', lock, 'true']);
});

it('holds the lock for a gated foreground payload after the exec attachment is killed', async () => {
  const detachedLock = `${directory}/detach-lock`;
  const attachedPid = `${directory}/detach-pid`;
  const release = `${directory}/detach-release`;
  const wrote = `${directory}/detach-wrote`;
  const ready = guestUpdateLatch();
  const controller = new AbortController();
  const prefix = `import os\nwith open(${JSON.stringify(attachedPid)}, 'w') as pid:\n    pid.write(str(os.getpid()))\n`;
  const disconnectingDriver = createLxdDriver({
    exec: createLocalExec(),
    streamingExec: (request, sink) =>
      stream(
        {
          ...request,
          ...(request.args
            ? { args: request.args.map((arg) => (arg === guestUpdateSource ? prefix + arg : arg)) }
            : {}),
        },
        sink,
      ),
    project: 'default',
    canStart: () => false,
  });
  const result = updateGuest(disconnectingDriver, name, {
    expectedInstanceId,
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(45_000)]),
    steps: [
      {
        kind: 'locked',
        path: detachedLock,
        waitSeconds: 0,
        createMode: 0o600,
        steps: [
          {
            kind: 'run',
            as: root,
            cwd: directory,
            output: 'stream',
            argv: [
              'python3',
              '-u',
              '-c',
              `
from pathlib import Path
from time import monotonic, sleep
import sys
release, wrote = map(Path, sys.argv[1:])
print('ready')
end = monotonic() + 40
while not release.exists():
    assert monotonic() < end, 'release gate timed out'
    sleep(0.02)
# Exceed a pipe buffer after disconnect so completion requires output draining.
sys.stdout.buffer.write(b'x' * 131072)
sys.stdout.buffer.flush()
wrote.write_text('finished')
`,
              release,
              wrote,
            ],
          },
        ],
      },
    ],
    onOutput: ({ channel }) => {
      if (channel === 'stdout') ready.resolve();
    },
  });
  try {
    await Promise.race([
      ready.promise,
      result.then(() => {
        throw new Error('Payload never reached its gate');
      }),
    ]);
    const pid = await checked(['cat', attachedPid]);
    expect(pid).toMatch(/^[1-9][0-9]*$/);
    controller.abort();
    expect(await result).toMatchObject({
      status: 'indeterminate',
      steps: [{ status: 'indeterminate' }],
    });
    // Wait for the guest-side kill, since the client can exit before LXD handles the disconnect.
    await checked([
      'timeout',
      '15',
      '/bin/sh',
      '-c',
      'while kill -0 "$1" 2>/dev/null; do sleep .02; done',
      'wait',
      pid,
    ]);
    await checked(['test', '!', '-e', wrote]);
    expect(
      (await driver.exec(name, ['flock', '-n', '-E', '42', detachedLock, 'true'])).exitCode,
    ).toBe(42);
  } finally {
    controller.abort();
    await checked(['touch', release]);
    await result;
  }
  // The independent writer can take the lock only after the gated payload finishes.
  expect(await checked(['flock', '-w', '10', detachedLock, 'cat', wrote])).toBe('finished');
});

it('reports independent lock contention and preserves the lock inode for its next holder', async () => {
  const externalLock = `${directory}/external-lock`;
  const release = `${directory}/external-release`;
  const path = `${directory}/protected`;
  const gate = guestUpdateLatch();
  const holder = driver.execStream(
    name,
    [
      'flock',
      '-x',
      externalLock,
      '/bin/sh',
      '-c',
      'printf ready; n=0; until test -f "$1"; do n=$((n+1)); test "$n" -lt 300 || exit 8; sleep .1; done; printf prior > "$2"',
      'wait',
      release,
      path,
    ],
    { signal: AbortSignal.timeout(35000) },
    (channel) => {
      if (channel === 'stdout') gate.resolve();
    },
  );
  const apply = () =>
    updateGuest(driver, name, {
      expectedInstanceId,
      steps: [
        {
          kind: 'locked',
          path: externalLock,
          waitSeconds: 0.1,
          createMode: 0o600,
          steps: [
            {
              ...install(path, Buffer.from('protected')),
              expected: { bytes: Buffer.from('prior') },
            },
          ],
        },
      ],
    });
  let inode: string;
  try {
    await Promise.race([
      gate.promise,
      holder.then(() => {
        throw new Error('Lock holder exited before readiness');
      }),
    ]);
    inode = await checked(['stat', '-c', '%i %a', externalLock]);
    expect(await apply()).toMatchObject({
      status: 'partial',
      steps: [{ status: 'lock-busy' }, { status: 'skipped' }],
    });
    await checked(['test', '!', '-e', path]);
  } finally {
    await checked(['touch', release]);
    expect((await holder).exitCode).toBe(0);
  }
  expect(await apply()).toMatchObject({ status: 'completed', steps: [{ status: 'changed' }] });
  expect(await checked(['stat', '-c', '%i %a', externalLock])).toBe(inode);
});

it('applies numeric credentials, literal arguments, cwd and explicit environment', async () => {
  const as = { uid: 1234, gid: 1235, supplementaryGroups: [1236] };
  // Search permission comes from the supplementary group alone.
  const groupDir = '/opt/guest-update-group';
  await checked(['mkdir', '-m', '0710', groupDir]);
  await checked(['chgrp', '1236', groupDir]);
  const result = await updateGuest(driver, name, {
    expectedInstanceId,
    steps: [
      {
        kind: 'run',
        argv: [
          '/bin/sh',
          '-c',
          'id -u; id -g; id -G; pwd; printf "%s|%s|%s" "$LC_CTYPE" "$VALUE" "$1"',
          'show',
          'literal ; $value',
        ],
        as,
        cwd: groupDir,
        env: { LC_CTYPE: 'C', VALUE: 'line\nvalue' },
        output: 'buffered',
      },
    ],
  });
  expect(result).toMatchObject({
    status: 'completed',
    steps: [
      {
        status: 'completed',
        result: { stdout: `1234\n1235\n1235 1236\n${groupDir}\nC|line\nvalue|literal ; $value` },
      },
    ],
  });
  // The final directory is searchable but a parent denies the selected identity.
  const childDir = `${directory}/searchable`;
  await checked(['mkdir', '-m', '0755', childDir]);
  expect(
    await updateGuest(driver, name, {
      expectedInstanceId,
      steps: [
        {
          kind: 'run',
          argv: ['/bin/pwd'],
          cwd: childDir,
          as,
          output: 'buffered',
        },
      ],
    }),
  ).toMatchObject({ status: 'partial', steps: [{ status: 'failed' }] });
});

it('starts a timer after configuration and lock release and distinguishes repeated actions', async () => {
  const unit = 'ctp-guest-update';
  const marker = `${directory}/timer-ran`;
  const config = `${directory}/timer-config`;
  const service = `[Service]\nType=oneshot\nExecStart=/usr/bin/flock -n ${lock} /bin/sh -c 'test -f ${config} && touch ${marker}'\n`;
  const timer = `[Timer]\nOnActiveSec=1s\nAccuracySec=1ms\n[Install]\nWantedBy=timers.target\n`;
  const steps: Parameters<typeof updateGuest>[2]['steps'] = [
    {
      kind: 'locked',
      path: lock,
      waitSeconds: 0,
      createMode: 0o600,
      steps: [
        install(`/etc/systemd/system/${unit}.service`, Buffer.from(service)),
        install(`/etc/systemd/system/${unit}.timer`, Buffer.from(timer)),
      ],
    },
    { kind: 'systemd', action: 'daemon-reload' },
    {
      kind: 'locked',
      path: lock,
      waitSeconds: 0,
      createMode: 0o600,
      steps: [
        install(config, Buffer.from('ready')),
        {
          kind: 'run',
          argv: ['/usr/bin/test', '!', '-e', marker],
          as: root,
          cwd: directory,
          output: 'buffered',
        },
      ],
    },
    { kind: 'systemd', action: 'enable', unit: `${unit}.timer` },
    { kind: 'systemd', action: 'start', unit: `${unit}.timer` },
    { kind: 'systemd', action: 'enable', unit: `${unit}.timer` },
    { kind: 'systemd', action: 'start', unit: `${unit}.timer` },
  ];
  expect(await updateGuest(driver, name, { expectedInstanceId, steps })).toMatchObject({
    status: 'completed',
    steps: [
      { status: 'changed' },
      { status: 'changed' },
      { status: 'completed' },
      { status: 'changed' },
      { status: 'completed' },
      { status: 'changed' },
      { status: 'completed' },
      { status: 'already-satisfied' },
      { status: 'already-satisfied' },
    ],
  });
  await checked([
    '/bin/sh',
    '-c',
    'n=0; until test -f "$1"; do n=$((n+1)); test "$n" -lt 100 || exit 1; sleep .1; done',
    'wait',
    marker,
  ]);
  expect(
    await updateGuest(driver, name, {
      expectedInstanceId,
      steps: [
        { kind: 'systemd', action: 'restart', unit: `${unit}.timer` },
        { kind: 'systemd', action: 'stop', unit: `${unit}.timer` },
        { kind: 'systemd', action: 'stop', unit: `${unit}.timer` },
        { kind: 'systemd', action: 'disable', unit: `${unit}.timer` },
        { kind: 'systemd', action: 'disable', unit: `${unit}.timer` },
      ],
    }),
  ).toMatchObject({
    status: 'completed',
    steps: [
      { status: 'completed' },
      { status: 'completed' },
      { status: 'already-satisfied' },
      { status: 'changed' },
      { status: 'already-satisfied' },
    ],
  });
});
