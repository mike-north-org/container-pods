/** Exercise the supervisor's child lifetime independently of the LXD transport. */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { guestUpdateSource } from '../../src/lxd/guest-update-source.js';

// Exercise credential-independent behavior without requiring root on the test host.
const localSource = guestUpdateSource.replace(
  "user=identity['uid'], group=identity['gid'], extra_groups=identity['supplementaryGroups'],",
  '',
);

it('reports an immediate launch error under a time limit', () => {
  const source = localSource
    .replace('os.geteuid() != 0', 'False')
    .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
    .replace("os.setgid(identity['gid'])", 'pass')
    .replace("os.setuid(identity['uid'])", 'pass');
  const plan = {
    steps: [
      {
        kind: 'run',
        argv: ['/missing-executable'],
        cwd: '/',
        as: { uid: 0, gid: 0, supplementaryGroups: [] },
        timeoutSeconds: 1,
      },
    ],
  };
  const output = execFileSync('python3', ['-c', source], {
    input: JSON.stringify(plan),
    encoding: 'utf8',
    timeout: 1500,
  });
  expect(
    output
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as unknown[]),
  ).toEqual([['result', 0, 'failed', 'Guest could not perform the step'], ['done']]);
});

it('reports a failed fork as a failed step', () => {
  const source = localSource
    .replace('os.geteuid() != 0', 'False')
    .replace('        pid = os.fork()', "        raise OSError('fork failed')");
  const plan = {
    steps: [
      {
        kind: 'run',
        argv: ['/bin/sh', '-c', 'true'],
        cwd: '/',
        as: { uid: 0, gid: 0, supplementaryGroups: [] },
        timeoutSeconds: 1,
      },
    ],
  };
  const output = execFileSync('python3', ['-c', source], {
    input: JSON.stringify(plan),
    encoding: 'utf8',
    timeout: 1500,
  });
  expect(output).toContain('Guest could not perform the step');
});

it('closes the launch gate before a stalled done write', async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'guest-gate-')));
  const marker = join(directory, 'ran');
  const source = localSource
    .replace('os.geteuid() != 0', 'False')
    .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
    .replace("os.setgid(identity['gid'])", 'pass')
    .replace("os.setuid(identity['uid'])", 'pass')
    .replace('    active_pid = pid\n', '    time.sleep(0.3)\n    active_pid = pid\n')
    .replace("emit('done')", "time.sleep(5); emit('done')");
  const child = spawn('python3', ['-c', source], { stdio: ['pipe', 'pipe', 'ignore'] });
  try {
    child.stdin.end(
      JSON.stringify({
        steps: [
          {
            kind: 'run',
            argv: ['/bin/sh', '-c', 'touch "$1"', 'sh', marker],
            cwd: '/',
            as: { uid: 0, gid: 0, supplementaryGroups: [] },
            timeoutSeconds: 0.1,
          },
        ],
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(existsSync(marker)).toBe(false);
  } finally {
    child.stdout.destroy();
    child.kill('SIGKILL');
    rmSync(directory, { recursive: true, force: true });
  }
});

it('does not allow a child to run if the deadline expires before PID publication', () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'guest-pid-race-')));
  try {
    const marker = join(directory, 'ran');
    const source = localSource
      .replace('os.geteuid() != 0', 'False')
      .replace('info.st_uid != os.geteuid() or info.st_mode & 0o022', 'False')
      .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
      .replace("os.setgid(identity['gid'])", 'pass')
      .replace("os.setuid(identity['uid'])", 'pass')
      .replace('    active_pid = pid\n', '    time.sleep(0.3)\n    active_pid = pid\n');
    const plan = {
      lock: { path: join(directory, 'lock'), waitSeconds: 0, createMode: 0o600 },
      steps: [
        {
          kind: 'run',
          argv: ['/bin/sh', '-c', 'sleep 0.5; touch "$1"', 'sh', marker],
          cwd: '/',
          as: { uid: 0, gid: 0, supplementaryGroups: [] },
          timeoutSeconds: 0.1,
        },
      ],
    };
    const output = execFileSync('python3', ['-c', source], {
      input: JSON.stringify(plan),
      encoding: 'utf8',
      timeout: 1500,
    });
    expect(
      output
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as unknown[]),
    ).toEqual([['result', 0, 'indeterminate', 'Guest step time limit expired'], ['done']]);
    execFileSync('python3', [
      '-c',
      'import fcntl,sys; f=open(sys.argv[1]); fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)',
      plan.lock.path,
    ]);
    execFileSync('/bin/sleep', ['1']);
    expect(existsSync(marker)).toBe(false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('starts a command with SIGPIPE at its default disposition', () => {
  const source = localSource
    .replace('os.geteuid() != 0', 'False')
    .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
    .replace("os.setgid(identity['gid'])", 'pass')
    .replace("os.setuid(identity['uid'])", 'pass');
  const plan = {
    steps: [
      {
        kind: 'run',
        argv: ['/bin/sh', '-c', 'kill -PIPE $$; exit 7'],
        cwd: '/',
        as: { uid: 0, gid: 0, supplementaryGroups: [] },
      },
    ],
  };
  const output = execFileSync('python3', ['-c', source], {
    input: JSON.stringify(plan),
    encoding: 'utf8',
    timeout: 1500,
  });
  expect(output).toContain('["result",0,"failed",null,"SIGPIPE"]');
});

it('releases the lock when the launch fork is delayed', () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'guest-fork-')));
  try {
    const source = localSource
      .replace('os.geteuid() != 0', 'False')
      .replace('info.st_uid != os.geteuid() or info.st_mode & 0o022', 'False')
      .replace('        pid = os.fork()', '        time.sleep(5)\n        pid = os.fork()');
    const plan = {
      lock: { path: join(directory, 'lock'), waitSeconds: 0, createMode: 0o600 },
      steps: [
        {
          kind: 'run',
          argv: ['/bin/sh', '-c', 'true'],
          cwd: '/',
          as: { uid: 0, gid: 0, supplementaryGroups: [] },
          timeoutSeconds: 0.1,
        },
      ],
    };
    const output = execFileSync('python3', ['-c', source], {
      input: JSON.stringify(plan),
      encoding: 'utf8',
      timeout: 1500,
    });
    expect(output).toContain('indeterminate');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('expires if the deadline passes before the atomic result write', () => {
  const source = localSource
    .replace('os.geteuid() != 0', 'False')
    .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
    .replace("os.setgid(identity['gid'])", 'pass')
    .replace("os.setuid(identity['uid'])", 'pass')
    .replace(
      'if step_deadline is not None and time.monotonic() >= step_deadline:',
      'time.sleep(0.3)\n                if step_deadline is not None and time.monotonic() >= step_deadline:',
    );
  const plan = {
    steps: [
      {
        kind: 'run',
        argv: ['/bin/sh', '-c', 'true'],
        cwd: '/',
        as: { uid: 0, gid: 0, supplementaryGroups: [] },
        timeoutSeconds: 0.1,
      },
    ],
  };
  const output = execFileSync('python3', ['-c', source], {
    input: JSON.stringify(plan),
    encoding: 'utf8',
    timeout: 1500,
  });
  expect(output).toContain('indeterminate');
});

it('reports timeout when interrupted before any result bytes are written', () => {
  const source = localSource
    .replace('os.geteuid() != 0', 'False')
    .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
    .replace("os.setgid(identity['gid'])", 'pass')
    .replace("os.setuid(identity['uid'])", 'pass')
    .replace(
      'select.select([], [sys.stdout.fileno()], [])',
      'time.sleep(0.3); select.select([], [sys.stdout.fileno()], [])',
    );
  const plan = {
    steps: [
      {
        kind: 'run',
        argv: ['/bin/sh', '-c', 'true'],
        cwd: '/',
        as: { uid: 0, gid: 0, supplementaryGroups: [] },
        timeoutSeconds: 0.1,
      },
    ],
  };
  const output = execFileSync('python3', ['-c', source], {
    input: JSON.stringify(plan),
    encoding: 'utf8',
    timeout: 1500,
  });
  expect(output).toContain('indeterminate');
});

it('accepts a Linux probe without non-reaping wait support', () => {
  const source = localSource
    .replace('os.geteuid() != 0', 'False')
    .replace(
      'main(json.load(sys.stdin))',
      "sys.platform = 'linux'\nif hasattr(os, 'waitid'): del os.waitid\nmain(json.load(sys.stdin))",
    );
  expect(
    execFileSync('python3', ['-c', source], {
      input: JSON.stringify({ probe: true }),
      encoding: 'utf8',
    }),
  ).toContain('container-pods-guest-update/1');
});

it('suppresses subsequent records after a short result write', () => {
  const source = localSource
    .replace('os.geteuid() != 0', 'False')
    .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
    .replace("os.setgid(identity['gid'])", 'pass')
    .replace("os.setuid(identity['uid'])", 'pass')
    .replace(
      'if os.write(sys.stdout.fileno(), data) != len(data):',
      'if os.write(sys.stdout.fileno(), data[:3]) != len(data):',
    );
  const plan = {
    steps: [
      {
        kind: 'run',
        argv: ['/bin/sh', '-c', 'true'],
        cwd: '/',
        as: { uid: 0, gid: 0, supplementaryGroups: [] },
        timeoutSeconds: 1,
      },
    ],
  };
  const output = execFileSync('python3', ['-c', source], {
    input: JSON.stringify(plan),
    encoding: 'utf8',
    timeout: 1500,
  });
  expect(output).toBe('["r');
});

it('refuses an oversized result rather than writing a non-atomic frame', () => {
  const source = localSource
    .replace('os.geteuid() != 0', 'False')
    .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
    .replace("os.setgid(identity['gid'])", 'pass')
    .replace("os.setuid(identity['uid'])", 'pass')
    .replace('result = run(index, step)', "result = ('failed', 'x' * 600)");
  const plan = {
    steps: [
      {
        kind: 'run',
        argv: ['/bin/sh', '-c', 'true'],
        cwd: '/',
        as: { uid: 0, gid: 0, supplementaryGroups: [] },
        timeoutSeconds: 1,
      },
    ],
  };
  expect(() =>
    execFileSync('python3', ['-c', source], {
      input: JSON.stringify(plan),
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['pipe', 'pipe', 'pipe'],
    }),
  ).toThrow();
});

it('keeps a signaled command result within the atomic frame bound', () => {
  const source = localSource
    .replace('os.geteuid() != 0', 'False')
    .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
    .replace("os.setgid(identity['gid'])", 'pass')
    .replace("os.setuid(identity['uid'])", 'pass');
  const plan = {
    steps: [
      {
        kind: 'run',
        argv: ['/bin/sh', '-c', 'kill -TERM $$'],
        cwd: '/',
        as: { uid: 0, gid: 0, supplementaryGroups: [] },
      },
    ],
  };
  const output = execFileSync('python3', ['-c', source], {
    input: JSON.stringify(plan),
    encoding: 'utf8',
    timeout: 1500,
  });
  const first = output.split('\n')[0];
  expect(first).toBe('["result",0,"failed",null,"SIGTERM"]');
  expect(Buffer.byteLength(first ?? '') + 1).toBeLessThanOrEqual(512);
});

it('runs a later unlimited step after a timed step completes', () => {
  const source = localSource
    .replace('os.geteuid() != 0', 'False')
    .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
    .replace("os.setgid(identity['gid'])", 'pass')
    .replace("os.setuid(identity['uid'])", 'pass');
  const action = {
    kind: 'run',
    argv: ['/bin/sh', '-c', 'true'],
    cwd: '/',
    as: { uid: 0, gid: 0, supplementaryGroups: [] },
  };
  const output = execFileSync('python3', ['-c', source], {
    input: JSON.stringify({ steps: [{ ...action, timeoutSeconds: 0.5 }, action] }),
    encoding: 'utf8',
    timeout: 2000,
  });
  expect(
    output
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as unknown[]),
  ).toEqual([['result', 0, 'completed', 0, null], ['result', 1, 'completed', 0, null], ['done']]);
});

it('preserves the default alarm action for an unlimited step after a timed step', () => {
  const source = localSource
    .replace('os.geteuid() != 0', 'False')
    .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
    .replace("os.setgid(identity['gid'])", 'pass')
    .replace("os.setuid(identity['uid'])", 'pass');
  const action = {
    kind: 'run',
    argv: ['/bin/sh', '-c', 'true'],
    cwd: '/',
    as: { uid: 0, gid: 0, supplementaryGroups: [] },
  };
  const output = execFileSync('python3', ['-c', source], {
    input: JSON.stringify({
      steps: [
        { ...action, timeoutSeconds: 1 },
        { ...action, argv: ['/bin/sh', '-c', 'kill -ALRM $$; exit 7'] },
      ],
    }),
    encoding: 'utf8',
    timeout: 2000,
  });
  expect(output).toContain('["result",1,"failed",null,"SIGALRM"]');
});

it('enforces a deadline when the inherited alarm mask blocks delivery', () => {
  const source = localSource
    .replace('os.geteuid() != 0', 'False')
    .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
    .replace("os.setgid(identity['gid'])", 'pass')
    .replace("os.setuid(identity['uid'])", 'pass')
    .replace(
      'main(json.load(sys.stdin))',
      'signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGALRM})\nmain(json.load(sys.stdin))',
    );
  const output = execFileSync('python3', ['-c', source], {
    input: JSON.stringify({
      steps: [
        {
          kind: 'run',
          argv: ['/bin/sleep', '5'],
          cwd: '/',
          as: { uid: 0, gid: 0, supplementaryGroups: [] },
          timeoutSeconds: 0.1,
        },
      ],
    }),
    encoding: 'utf8',
    timeout: 1000,
  });
  expect(output).toContain('["result",0,"indeterminate","Guest step time limit expired"]');
});

it('restores the inherited alarm mask for a later unlimited step', () => {
  const source = localSource
    .replace('os.geteuid() != 0', 'False')
    .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
    .replace("os.setgid(identity['gid'])", 'pass')
    .replace("os.setuid(identity['uid'])", 'pass')
    .replace(
      'main(json.load(sys.stdin))',
      'signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGALRM})\nmain(json.load(sys.stdin))',
    );
  const action = {
    kind: 'run',
    argv: ['/bin/sh', '-c', 'true'],
    cwd: '/',
    as: { uid: 0, gid: 0, supplementaryGroups: [] },
  };
  const output = execFileSync('python3', ['-c', source], {
    input: JSON.stringify({
      steps: [
        { ...action, timeoutSeconds: 1 },
        { ...action, argv: ['/bin/sh', '-c', 'kill -ALRM $$; exit 7'] },
      ],
    }),
    encoding: 'utf8',
    timeout: 2000,
  });
  expect(output).toContain('["result",1,"failed",7,null]');
});

it('reaps each completed timed child before starting the next step', () => {
  const source = localSource
    .replace('os.geteuid() != 0', 'False')
    .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
    .replace("os.setgid(identity['gid'])", 'pass')
    .replace("os.setuid(identity['uid'])", 'pass')
    .replace(
      '    for index, step in enumerate(steps):',
      "    for index, step in enumerate(steps):\n        try:\n            os.waitpid(-1, os.WNOHANG)\n            raise RuntimeError('unreaped child')\n        except ChildProcessError:\n            pass",
    );
  const step = {
    kind: 'run',
    argv: ['/bin/sh', '-c', 'true'],
    cwd: '/',
    as: { uid: 0, gid: 0, supplementaryGroups: [] },
    timeoutSeconds: 1,
  };
  const output = execFileSync('python3', ['-c', source], {
    input: JSON.stringify({ steps: Array.from({ length: 30 }, () => step) }),
    encoding: 'utf8',
    timeout: 5000,
  });
  expect(output.split('\n').filter(Boolean)).toHaveLength(31);
  expect(output).toContain('["result",29,"completed",0,null]');
});

it('signals the leader before its group when expiry races with session creation', () => {
  const source = localSource
    .replace('os.geteuid() != 0', 'False')
    .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
    .replace("os.setgid(identity['gid'])", 'pass')
    .replace("os.setuid(identity['uid'])", 'pass')
    .replace(
      'def spawn_step(step, env, input_file):',
      `race_go_r, race_go_w = os.pipe()
race_ready_r, race_ready_w = os.pipe()
race_worker_r, race_worker_w = os.pipe()
def spawn_step(step, env, input_file):`,
    )
    .replace(
      '            os.setsid()',
      `            if not select.select([race_go_r], [], [], 3)[0]: os._exit(90)
            os.read(race_go_r, 1)
            os.setsid()
            worker = os.fork()
            if worker == 0:
                os.close(race_worker_r)
                os.write(race_ready_w, b'R')
                signal.pause()
                os._exit(91)
            os.write(race_ready_w, b'S')
            signal.pause()
            os._exit(92)`,
    )
    .replace(
      'os.kill(active_pid, signal.SIGKILL)',
      "os.write(2, b'leader\\n'); os.close(race_worker_w); os.write(race_go_w, b'G'); ready = b''\n                    while len(ready) < 2:\n                        if not select.select([race_ready_r], [], [], 3)[0]: raise RuntimeError('race readiness timeout')\n                        ready += os.read(race_ready_r, 2 - len(ready))\n                    assert sorted(ready) == sorted(b'RS'); os.kill(active_pid, signal.SIGKILL)",
    )
    .replace(
      'os.killpg(active_pid, signal.SIGKILL)',
      "os.write(2, b'group\\n'); os.killpg(active_pid, signal.SIGKILL); assert select.select([race_worker_r], [], [], 3)[0] and os.read(race_worker_r, 1) == b''; os.write(2, b'killed\\n')",
    );
  const child = spawn('python3', ['-c', source], { stdio: ['pipe', 'pipe', 'pipe'] });
  return new Promise<void>((resolve, reject) => {
    const deadline = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('launch race test timed out'));
    }, 5000);
    let diagnostics = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => (diagnostics += chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(deadline);
      try {
        expect(code).toBe(0);
        expect(diagnostics).toBe('leader\ngroup\nkilled\n');
        resolve();
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
    child.stdin.end(
      JSON.stringify({
        steps: [
          {
            kind: 'run',
            argv: ['/bin/true'],
            cwd: '/',
            as: { uid: 0, gid: 0, supplementaryGroups: [] },
            timeoutSeconds: 0.1,
          },
        ],
      }),
    );
  });
});

it.each([0.000001, Number.MIN_VALUE])(
  'handles an immediately expiring step timer %s',
  (timeoutSeconds) => {
    const source = localSource
      .replace('os.geteuid() != 0', 'False')
      .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
      .replace("os.setgid(identity['gid'])", 'pass')
      .replace("os.setuid(identity['uid'])", 'pass');
    const plan = {
      steps: [
        {
          kind: 'run',
          argv: ['/bin/sleep', '2'],
          cwd: '/',
          as: { uid: 0, gid: 0, supplementaryGroups: [] },
          timeoutSeconds,
        },
      ],
    };
    const output = execFileSync('python3', ['-c', source], {
      input: JSON.stringify(plan),
      encoding: 'utf8',
      timeout: 1500,
    });
    expect(output).toContain('indeterminate');
  },
);

it('times out while delivering a failure acknowledgement', () => {
  const source = localSource
    .replace('os.geteuid() != 0', 'False')
    .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
    .replace("os.setgid(identity['gid'])", 'pass')
    .replace("os.setuid(identity['uid'])", 'pass')
    .replace('result = run(index, step)', "raise OSError('test')")
    .replace(
      "delivered = emit('result', index, *result)",
      "time.sleep(5)\n            delivered = emit('result', index, *result)",
    );
  const plan = {
    steps: [
      {
        kind: 'run',
        argv: ['/bin/sh', '-c', 'true'],
        cwd: '/',
        as: { uid: 0, gid: 0, supplementaryGroups: [] },
        timeoutSeconds: 0.1,
      },
    ],
  };
  const output = execFileSync('python3', ['-c', source], {
    input: JSON.stringify(plan),
    encoding: 'utf8',
    timeout: 1500,
  });
  expect(output).toContain('indeterminate');
});

it('releases the lock before a stalled done write', async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'guest-done-')));
  const path = join(directory, 'lock');
  const marker = join(directory, 'done-started');
  const source = localSource
    .replace('os.geteuid() != 0', 'False')
    .replace('info.st_uid != os.geteuid() or info.st_mode & 0o022', 'False')
    .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
    .replace("os.setgid(identity['gid'])", 'pass')
    .replace("os.setuid(identity['uid'])", 'pass')
    .replace(
      "emit('done')",
      `open(${JSON.stringify(marker)}, 'w').close(); time.sleep(5); emit('done')`,
    );
  const child = spawn('python3', ['-c', source], { stdio: ['pipe', 'pipe', 'ignore'] });
  try {
    child.stdin.end(
      JSON.stringify({
        lock: { path, waitSeconds: 0, createMode: 0o600 },
        steps: [
          {
            kind: 'run',
            argv: ['/bin/sh', '-c', 'true'],
            cwd: '/',
            as: { uid: 0, gid: 0, supplementaryGroups: [] },
            timeoutSeconds: 1,
          },
        ],
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(existsSync(marker)).toBe(true);
    execFileSync(
      'python3',
      [
        '-c',
        'import fcntl,sys; f=open(sys.argv[1]); fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)',
        path,
      ],
      { timeout: 1000 },
    );
  } finally {
    child.stdout.destroy();
    child.kill('SIGKILL');
    rmSync(directory, { recursive: true, force: true });
  }
});

it('does not replace a fully written result when the timer fires immediately afterward', () => {
  const source = localSource
    .replace('os.geteuid() != 0', 'False')
    .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
    .replace("os.setgid(identity['gid'])", 'pass')
    .replace("os.setuid(identity['uid'])", 'pass')
    .replace('result_written = True', 'time.sleep(0.3)\n                result_written = True');
  const plan = {
    steps: [
      {
        kind: 'run',
        argv: ['/bin/sh', '-c', 'true'],
        cwd: '/',
        as: { uid: 0, gid: 0, supplementaryGroups: [] },
        timeoutSeconds: 0.1,
      },
    ],
  };
  const output = execFileSync('python3', ['-c', source], {
    input: JSON.stringify(plan),
    encoding: 'utf8',
    timeout: 1500,
  });
  expect(
    output
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as unknown[]),
  ).toEqual([['result', 0, 'completed', 0, null], ['done']]);
});

it('does not signal the process group after a complete result frame', () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'guest-result-complete-')));
  try {
    const marker = join(directory, 'signaled');
    const source = localSource
      .replace('os.geteuid() != 0', 'False')
      .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
      .replace("os.setgid(identity['gid'])", 'pass')
      .replace("os.setuid(identity['uid'])", 'pass')
      .replace(
        'os.killpg(active_pid, signal.SIGKILL)',
        `open(${JSON.stringify(marker)}, 'w').close()`,
      )
      .replace('result_written = True', 'time.sleep(0.3)\n                result_written = True');
    const plan = {
      steps: [
        {
          kind: 'run',
          argv: ['/bin/sh', '-c', 'true'],
          cwd: '/',
          as: { uid: 0, gid: 0, supplementaryGroups: [] },
          timeoutSeconds: 0.1,
        },
      ],
    };
    execFileSync('python3', ['-c', source], {
      input: JSON.stringify(plan),
      encoding: 'utf8',
      timeout: 1500,
    });
    expect(existsSync(marker)).toBe(false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('releases a lock while its result stream is backpressured', async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'guest-pressure-')));
  const path = join(directory, 'lock');
  const source = localSource
    .replace('os.geteuid() != 0', 'False')
    .replace('info.st_uid != os.geteuid() or info.st_mode & 0o022', 'False')
    .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
    .replace("os.setgid(identity['gid'])", 'pass')
    .replace("os.setuid(identity['uid'])", 'pass');
  const child = spawn('python3', ['-c', source], { stdio: ['pipe', 'pipe', 'ignore'] });
  try {
    const plan = {
      lock: { path, waitSeconds: 0, createMode: 0o600 },
      steps: [
        {
          kind: 'run',
          argv: ['/usr/bin/yes'],
          cwd: '/',
          as: { uid: 0, gid: 0, supplementaryGroups: [] },
          timeoutSeconds: 0.2,
        },
      ],
    };
    child.stdin.end(JSON.stringify(plan));
    await new Promise((resolve) => setTimeout(resolve, 700));
    execFileSync(
      'python3',
      [
        '-c',
        'import fcntl,sys; f=open(sys.argv[1]); fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)',
        path,
      ],
      { timeout: 1000 },
    );
  } finally {
    child.stdout.destroy();
    child.kill('SIGKILL');
    rmSync(directory, { recursive: true, force: true });
  }
});

it('releases the lock when the result write is blocked by a full pipe', async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'guest-result-pressure-')));
  const path = join(directory, 'lock');
  const source = localSource
    .replace('os.geteuid() != 0', 'False')
    .replace('info.st_uid != os.geteuid() or info.st_mode & 0o022', 'False')
    .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
    .replace("os.setgid(identity['gid'])", 'pass')
    .replace("os.setuid(identity['uid'])", 'pass')
    .replace(
      'select.select([], [sys.stdout.fileno()], [])',
      `open(${JSON.stringify(join(directory, 'waiting'))}, 'w').close(); select.select([], [sys.stdout.fileno()], []); open(${JSON.stringify(join(directory, 'writable'))}, 'w').close()`,
    )
    .replace(
      "delivered = emit('result', index, *result)",
      `os.set_blocking(1, False)\n            for _ in range(5):\n                try:\n                    while True: os.write(1, b'x' * 4096)\n                except BlockingIOError:\n                    time.sleep(0.05)\n            os.set_blocking(1, True)\n            open(${JSON.stringify(join(directory, 'ready'))}, 'w').close()\n            delivered = emit('result', index, *result)`,
    );
  const child = spawn('python3', ['-c', source], { stdio: ['pipe', 'pipe', 'ignore'] });
  try {
    child.stdin.end(
      JSON.stringify({
        lock: { path, waitSeconds: 0, createMode: 0o600 },
        steps: [
          {
            kind: 'run',
            argv: ['/bin/sh', '-c', 'true'],
            cwd: '/',
            as: { uid: 0, gid: 0, supplementaryGroups: [] },
            timeoutSeconds: 1,
          },
        ],
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(existsSync(join(directory, 'ready'))).toBe(true);
    expect(existsSync(join(directory, 'waiting'))).toBe(true);
    expect(existsSync(join(directory, 'writable'))).toBe(false);
    execFileSync(
      'python3',
      [
        '-c',
        'import fcntl,sys; f=open(sys.argv[1]); fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)',
        path,
      ],
      { timeout: 1000 },
    );
  } finally {
    child.stdout.destroy();
    child.kill('SIGKILL');
    rmSync(directory, { recursive: true, force: true });
  }
});

it('unlocks even if signaling the process group fails', () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'guest-signal-')));
  try {
    const source = localSource
      .replace('os.geteuid() != 0', 'False')
      .replace('info.st_uid != os.geteuid() or info.st_mode & 0o022', 'False')
      .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
      .replace("os.setgid(identity['gid'])", 'pass')
      .replace("os.setuid(identity['uid'])", 'pass')
      .replace('os.killpg(active_pid, signal.SIGKILL)', "raise OSError('test failure')");
    const path = join(directory, 'lock');
    const plan = {
      lock: { path, waitSeconds: 0, createMode: 0o600 },
      steps: [
        {
          kind: 'run',
          argv: ['/bin/sleep', '5'],
          cwd: '/',
          as: { uid: 0, gid: 0, supplementaryGroups: [] },
          timeoutSeconds: 0.1,
        },
      ],
    };
    const output = execFileSync('python3', ['-c', source], {
      input: JSON.stringify(plan),
      encoding: 'utf8',
      timeout: 1500,
    });
    expect(output).toContain('indeterminate');
    execFileSync('python3', [
      '-c',
      'import fcntl,sys; f=open(sys.argv[1]); fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)',
      path,
    ]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('does not append records after an interrupted partial frame', () => {
  const source = localSource
    .replace('os.geteuid() != 0', 'False')
    .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
    .replace("os.setgid(identity['gid'])", 'pass')
    .replace("os.setuid(identity['uid'])", 'pass')
    .replace(
      'while data:\n            written = os.write(sys.stdout.fileno(), data)',
      "if record[0] == 'stdout':\n            os.write(sys.stdout.fileno(), data[:3])\n            time.sleep(5)\n        while data:\n            written = os.write(sys.stdout.fileno(), data)",
    );
  const plan = {
    steps: [
      {
        kind: 'run',
        argv: ['/bin/sh', '-c', 'printf x'],
        cwd: '/',
        as: { uid: 0, gid: 0, supplementaryGroups: [] },
        timeoutSeconds: 0.1,
      },
    ],
  };
  const output = execFileSync('python3', ['-c', source], {
    input: JSON.stringify(plan),
    encoding: 'utf8',
    timeout: 1500,
  });
  expect(output).toBe('["s');
});

it('releases the lock when reaping stalls', () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'guest-reap-')));
  try {
    const source = localSource
      .replace('os.geteuid() != 0', 'False')
      .replace('info.st_uid != os.geteuid() or info.st_mode & 0o022', 'False')
      .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
      .replace("os.setgid(identity['gid'])", 'pass')
      .replace("os.setuid(identity['uid'])", 'pass')
      .replace(
        'while True:\n                            old_mask',
        'while True:\n                            time.sleep(5)\n                            old_mask',
      );
    const plan = {
      lock: { path: join(directory, 'lock'), waitSeconds: 0, createMode: 0o600 },
      steps: [
        {
          kind: 'run',
          argv: ['/bin/sh', '-c', 'true'],
          cwd: '/',
          as: { uid: 0, gid: 0, supplementaryGroups: [] },
          timeoutSeconds: 0.1,
        },
      ],
    };
    const output = execFileSync('python3', ['-c', source], {
      input: JSON.stringify(plan),
      encoding: 'utf8',
      timeout: 1500,
    });
    expect(output).toContain('indeterminate');
    const lockCheck =
      'import fcntl,sys; f=open(sys.argv[1]); fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)';
    execFileSync('python3', ['-c', lockCheck, plan.lock.path], { timeout: 1000 });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('distinguishes launch failure from a command exiting 127', () => {
  const source = localSource
    .replace('os.geteuid() != 0', 'False')
    .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
    .replace("os.setgid(identity['gid'])", 'pass')
    .replace("os.setuid(identity['uid'])", 'pass');
  const run = (argv: string[]): unknown[][] => {
    const plan = {
      steps: [{ kind: 'run', argv, cwd: '/', as: { uid: 0, gid: 0, supplementaryGroups: [] } }],
    };
    return execFileSync('python3', ['-c', source], {
      input: JSON.stringify(plan),
      encoding: 'utf8',
      timeout: 2000,
    })
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as unknown[]);
  };
  expect(run(['/path/does-not-exist'])).toEqual([
    ['result', 0, 'failed', 'Guest could not perform the step'],
    ['done'],
  ]);
  expect(run(['/bin/sh', '-c', 'exit 127'])).toEqual([
    ['result', 0, 'failed', 127, null],
    ['done'],
  ]);
});

it('releases the lock if the result write stalls', () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'guest-result-')));
  try {
    const source = localSource
      .replace('os.geteuid() != 0', 'False')
      .replace('info.st_uid != os.geteuid() or info.st_mode & 0o022', 'False')
      .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
      .replace("os.setgid(identity['gid'])", 'pass')
      .replace("os.setuid(identity['uid'])", 'pass')
      .replace(
        "delivered = emit('result', index, *result)",
        "time.sleep(5)\n            delivered = emit('result', index, *result)",
      );
    const plan = {
      lock: { path: join(directory, 'lock'), waitSeconds: 0, createMode: 0o600 },
      steps: [
        {
          kind: 'run',
          argv: ['/bin/sh', '-c', 'true'],
          cwd: '/',
          as: { uid: 0, gid: 0, supplementaryGroups: [] },
          timeoutSeconds: 0.1,
        },
      ],
    };
    const output = execFileSync('python3', ['-c', source], {
      input: JSON.stringify(plan),
      encoding: 'utf8',
      timeout: 1500,
    });
    expect(output).toContain('indeterminate');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('releases the lock when launch stalls before exec', () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'guest-launch-')));
  try {
    const source = localSource
      .replace('os.geteuid() != 0', 'False')
      .replace('info.st_uid != os.geteuid() or info.st_mode & 0o022', 'False')
      .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
      .replace("os.setgid(identity['gid'])", 'pass')
      .replace("os.setuid(identity['uid'])", 'pass')
      .replace("os.chdir(step['cwd'])", "time.sleep(5); os.chdir(step['cwd'])");
    const plan = {
      lock: { path: join(directory, 'lock'), waitSeconds: 0, createMode: 0o600 },
      steps: [
        {
          kind: 'run',
          argv: ['/bin/sh', '-c', 'true'],
          cwd: '/',
          as: { uid: 0, gid: 0, supplementaryGroups: [] },
          timeoutSeconds: 0.1,
        },
      ],
    };
    const output = execFileSync('python3', ['-c', source], {
      input: JSON.stringify(plan),
      encoding: 'utf8',
      timeout: 1500,
    });
    expect(output).toContain('indeterminate');
    const lockCheck =
      'import fcntl,sys; f=open(sys.argv[1]); fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)';
    execFileSync('python3', ['-c', lockCheck, plan.lock.path], { timeout: 1000 });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('releases its lock after timeout and permits another batch', () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'guest-lock-')));
  try {
    const source = localSource
      .replace('os.geteuid() != 0', 'False')
      .replace('info.st_uid != os.geteuid() or info.st_mode & 0o022', 'False')
      .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
      .replace("os.setgid(identity['gid'])", 'pass')
      .replace("os.setuid(identity['uid'])", 'pass');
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
  const source = localSource
    .replace('os.geteuid() != 0', 'False')
    .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
    .replace("os.setgid(identity['gid'])", 'pass')
    .replace("os.setuid(identity['uid'])", 'pass');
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
  const source = localSource
    .replace('os.geteuid() != 0', 'False')
    .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
    .replace("os.setgid(identity['gid'])", 'pass')
    .replace("os.setuid(identity['uid'])", 'pass');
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
  const source = localSource
    .replace('os.geteuid() != 0', 'False')
    .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
    .replace("os.setgid(identity['gid'])", 'pass')
    .replace("os.setuid(identity['uid'])", 'pass');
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
  const source = localSource
    .replace('os.geteuid() != 0', 'False')
    .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
    .replace("os.setgid(identity['gid'])", 'pass')
    .replace("os.setuid(identity['uid'])", 'pass');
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
  const source = localSource
    .replace('os.geteuid() != 0', 'False')
    .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
    .replace("os.setgid(identity['gid'])", 'pass')
    .replace("os.setuid(identity['uid'])", 'pass');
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
  const source = localSource
    .replace('os.geteuid() != 0', 'False')
    .replaceAll('except ProcessLookupError:', 'except (ProcessLookupError, PermissionError):')
    .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
    .replace("os.setgid(identity['gid'])", 'pass')
    .replace("os.setuid(identity['uid'])", 'pass');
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
  const source = localSource
    .replace('os.geteuid() != 0', 'False')
    .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
    .replace("os.setgid(identity['gid'])", 'pass')
    .replace("os.setuid(identity['uid'])", 'pass');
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
  const source = localSource
    .replace('os.geteuid() != 0', 'False')
    .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
    .replace("os.setgid(identity['gid'])", 'pass')
    .replace("os.setuid(identity['uid'])", 'pass');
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
  const source = localSource
    .replace('os.geteuid() != 0', 'False')
    .replace("os.setgroups(identity['supplementaryGroups'])", 'pass')
    .replace("os.setgid(identity['gid'])", 'pass')
    .replace("os.setuid(identity['uid'])", 'pass');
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
