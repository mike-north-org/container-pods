/** Exercise the supervisor's child lifetime independently of the LXD transport. */
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { guestUpdateSource } from '../../src/lxd/guest-update-source.js';

it('releases its lock after timeout and permits another batch', () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'guest-lock-')));
  try {
    const source = guestUpdateSource
      .replace('os.geteuid() != 0', 'False')
      .replace('info.st_uid != os.geteuid() or info.st_mode & 0o022', 'False')
      .replace(
        "user=identity['uid'], group=identity['gid'], extra_groups=identity['supplementaryGroups'],",
        '',
      );
    const action = {
      kind: 'run',
      argv: ['/bin/sleep', '5'],
      cwd: '/',
      as: { uid: 0, gid: 0, supplementaryGroups: [] },
      timeoutSeconds: 0.1,
    };
    const plan = {
      lock: { path: join(directory, 'lock'), waitSeconds: 0, createMode: 0o600 },
      steps: [action],
    };
    const invoke = (value: unknown): string =>
      execFileSync('python3', ['-c', source], {
        input: JSON.stringify(value),
        encoding: 'utf8',
        timeout: 2000,
      });
    expect(invoke(plan)).toContain('indeterminate');
    expect(invoke({ ...plan, steps: [{ ...action, argv: ['/bin/sh', '-c', 'true'] }] })).toContain(
      'completed',
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('honours a deadline when the output consumer stops reading', async () => {
  const source = guestUpdateSource
    .replace('os.geteuid() != 0', 'False')
    .replace(
      "user=identity['uid'], group=identity['gid'], extra_groups=identity['supplementaryGroups'],",
      '',
    );
  const child = spawn('python3', ['-c', source], { stdio: ['pipe', 'pipe', 'ignore'] });
  child.stdin.end(
    JSON.stringify({
      steps: [
        {
          kind: 'run',
          argv: ['/usr/bin/yes'],
          cwd: '/',
          as: { uid: 0, gid: 0, supplementaryGroups: [] },
          timeoutSeconds: 0.1,
        },
      ],
    }),
  );
  const exited = await Promise.race([
    new Promise<boolean>((resolve) =>
      child.once('exit', () => {
        resolve(true);
      }),
    ),
    new Promise<boolean>((resolve) =>
      setTimeout(() => {
        resolve(false);
      }, 1500),
    ),
  ]);
  if (!exited) child.kill('SIGKILL');
  child.stdout.destroy();
  expect(exited).toBe(true);
});

it('preserves command output and exit evidence without limits', () => {
  const source = guestUpdateSource
    .replace('os.geteuid() != 0', 'False')
    .replace(
      "user=identity['uid'], group=identity['gid'], extra_groups=identity['supplementaryGroups'],",
      '',
    );
  const plan = {
    steps: [
      {
        kind: 'run',
        argv: ['/bin/sh', '-c', 'printf abc; exit 7'],
        cwd: '/',
        as: { uid: 0, gid: 0, supplementaryGroups: [] },
      },
    ],
  };
  const output = execFileSync('python3', ['-c', source], {
    input: JSON.stringify(plan),
    encoding: 'utf8',
    timeout: 2000,
  });
  expect(
    output
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as unknown[]),
  ).toEqual([['stdout', 0, 'YWJj'], ['result', 0, 'failed', 7, null], ['done']]);
});

it('accepts a large finite timeout for a promptly exiting command', () => {
  const source = guestUpdateSource
    .replace('os.geteuid() != 0', 'False')
    .replace(
      "user=identity['uid'], group=identity['gid'], extra_groups=identity['supplementaryGroups'],",
      '',
    );
  const plan = {
    steps: [
      {
        kind: 'run',
        argv: ['/bin/sh', '-c', 'true'],
        cwd: '/',
        as: { uid: 0, gid: 0, supplementaryGroups: [] },
        timeoutSeconds: 1e100,
      },
    ],
  };
  const output = execFileSync('python3', ['-c', source], {
    input: JSON.stringify(plan),
    encoding: 'utf8',
    timeout: 2000,
  });
  expect(
    output
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as unknown[]),
  ).toEqual([['result', 0, 'completed', 0, null], ['done']]);
});

it('reports a sleeping command as indeterminate when its deadline expires', () => {
  const source = guestUpdateSource
    .replace('os.geteuid() != 0', 'False')
    .replace(
      "user=identity['uid'], group=identity['gid'], extra_groups=identity['supplementaryGroups'],",
      '',
    );
  const plan = {
    steps: [
      {
        kind: 'run',
        argv: ['/bin/sleep', '5'],
        cwd: '/',
        as: {
          uid: process.getuid?.() ?? 0,
          gid: process.getgid?.() ?? 0,
          supplementaryGroups: process.getgroups?.() ?? [],
        },
        timeoutSeconds: 0.1,
      },
    ],
  };
  const output = execFileSync('python3', ['-c', source], {
    input: JSON.stringify(plan),
    encoding: 'utf8',
    timeout: 2000,
  });
  expect(
    output
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as unknown[]),
  ).toEqual([['result', 0, 'indeterminate', 'Guest step time limit expired'], ['done']]);
});

it('expires while a background child keeps output pipes open', () => {
  const source = guestUpdateSource
    .replace('os.geteuid() != 0', 'False')
    .replace(
      "user=identity['uid'], group=identity['gid'], extra_groups=identity['supplementaryGroups'],",
      '',
    );
  const plan = {
    steps: [
      {
        kind: 'run',
        argv: ['/bin/sh', '-c', 'sleep 5 &'],
        cwd: '/',
        as: {
          uid: process.getuid?.() ?? 0,
          gid: process.getgid?.() ?? 0,
          supplementaryGroups: process.getgroups?.() ?? [],
        },
        timeoutSeconds: 0.1,
      },
    ],
  };
  const output = execFileSync('python3', ['-c', source], {
    input: JSON.stringify(plan),
    encoding: 'utf8',
    timeout: 2000,
  });
  expect(
    output
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as unknown[]),
  ).toEqual([['result', 0, 'indeterminate', 'Guest step time limit expired'], ['done']]);
});

it('stops waiting for pipes held by a descendant that left the process group', () => {
  const source = guestUpdateSource
    .replace('os.geteuid() != 0', 'False')
    .replaceAll('except ProcessLookupError:', 'except (ProcessLookupError, PermissionError):')
    .replace(
      "user=identity['uid'], group=identity['gid'], extra_groups=identity['supplementaryGroups'],",
      '',
    );
  const script = 'import os,time\nif os.fork()==0:\n os.setsid()\n time.sleep(1)\n os._exit(0)';
  const plan = {
    steps: [
      {
        kind: 'run',
        argv: ['/usr/bin/python3', '-c', script],
        cwd: '/',
        as: { uid: 0, gid: 0, supplementaryGroups: [] },
        timeoutSeconds: 0.1,
      },
    ],
  };
  const output = execFileSync('python3', ['-c', source], {
    input: JSON.stringify(plan),
    encoding: 'utf8',
    timeout: 800,
  });
  expect(
    output
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as unknown[]),
  ).toEqual([['result', 0, 'indeterminate', 'Guest step time limit expired'], ['done']]);
});

it('truncates output without changing the command exit evidence', () => {
  const source = guestUpdateSource
    .replace('os.geteuid() != 0', 'False')
    .replace(
      "user=identity['uid'], group=identity['gid'], extra_groups=identity['supplementaryGroups'],",
      '',
    );
  const plan = {
    steps: [
      {
        kind: 'run',
        argv: ['/bin/sh', '-c', 'printf abcdef; exit 7'],
        cwd: '/',
        as: {
          uid: process.getuid?.() ?? 0,
          gid: process.getgid?.() ?? 0,
          supplementaryGroups: process.getgroups?.() ?? [],
        },
        maxOutputBytes: 3,
      },
    ],
  };
  const output = execFileSync('python3', ['-c', source], {
    input: JSON.stringify(plan),
    encoding: 'utf8',
    timeout: 2000,
  });
  expect(
    output
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as unknown[]),
  ).toEqual([['stdout', 0, 'YWJj'], ['result', 0, 'failed', 7, null, true], ['done']]);
});

it('continues draining output after reaching the limit', () => {
  const source = guestUpdateSource
    .replace('os.geteuid() != 0', 'False')
    .replace(
      "user=identity['uid'], group=identity['gid'], extra_groups=identity['supplementaryGroups'],",
      '',
    );
  const plan = {
    steps: [
      {
        kind: 'run',
        argv: [
          '/usr/bin/python3',
          '-c',
          "import sys; sys.stdout.write('x' * 1000000); sys.exit(9)",
        ],
        cwd: '/',
        as: { uid: 0, gid: 0, supplementaryGroups: [] },
        maxOutputBytes: 0,
      },
    ],
  };
  const output = execFileSync('python3', ['-c', source], {
    input: JSON.stringify(plan),
    encoding: 'utf8',
    timeout: 5000,
  });
  expect(
    output
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as unknown[]),
  ).toEqual([['result', 0, 'failed', 9, null, true], ['done']]);
});

it.each([
  [0, '', false],
  [3, 'abc', false],
  [4, 'abc', false],
  [2, 'ab', true],
] as const)('reports output at limit %i accurately', (limit, expected, truncated) => {
  const source = guestUpdateSource
    .replace('os.geteuid() != 0', 'False')
    .replace(
      "user=identity['uid'], group=identity['gid'], extra_groups=identity['supplementaryGroups'],",
      '',
    );
  const plan = {
    steps: [
      {
        kind: 'run',
        argv: ['/bin/sh', '-c', limit === 0 ? 'true' : 'printf abc'],
        cwd: '/',
        as: {
          uid: process.getuid?.() ?? 0,
          gid: process.getgid?.() ?? 0,
          supplementaryGroups: process.getgroups?.() ?? [],
        },
        maxOutputBytes: limit,
      },
    ],
  };
  const output = execFileSync('python3', ['-c', source], {
    input: JSON.stringify(plan),
    encoding: 'utf8',
    timeout: 2000,
  });
  const records: unknown[][] = output
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as unknown[]);
  const payload = records
    .filter((record) => record[0] === 'stdout')
    .map((record) => Buffer.from(record[2] as string, 'base64').toString())
    .join('');
  expect(payload).toBe(expected);
  expect(records.find((record) => record[0] === 'result')).toEqual(
    truncated ? ['result', 0, 'completed', 0, null, true] : ['result', 0, 'completed', 0, null],
  );
});
