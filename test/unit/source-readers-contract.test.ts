/** Source observations preserve evidence even when it cannot be used as a delta. */
import { expect, it } from 'vitest';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalExec } from '../../src/exec.js';
import {
  observeProcStat,
  parseProcPidStat,
  readNodeSources,
  readContainerEvidence,
} from '../../src/readers.js';
import type { Exec } from '../../src/exec.js';

it.each([
  'i386',
  'i486',
  'i586',
  'i686',
  'x86_64',
  'armv7l',
  'aarch64',
  'aarch64_be',
  'riscv64',
  's390x',
  's390',
  'loongarch64',
])('selects the generic flag ABI for %s', async (machine) => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'reader-generic-'));
  try {
    const marker = join(dir, 'marker');
    await writeFile(marker, 'accessible');
    const local = createLocalExec();
    const exec: Exec = (request) => {
      if (request.command === 'find')
        return Promise.resolve({
          exitCode: 0,
          signal: null,
          stderr: '',
          stdout: request.args?.at(-2) === 'container' ? '/run/systemd/container\n' : '',
        });
      if (request.args?.at(-1) === '/run/systemd/container') {
        const args = [...(request.args ?? [])];
        // Make the selected branch observable on platforms without Linux O_PATH.
        args[2] = (args[2] ?? '')
          .replace('$^O eq "linux"', '1')
          .replace('POSIX::uname()', `("Linux", "", "", "", "${machine}")`)
          .replace('010000000', 'O_RDONLY')
          .replace('O_RDONLY | O_NONBLOCK;', 'O_WRONLY;');
        args[3] = marker;
        return local({ ...request, args });
      }
      return Promise.resolve({ exitCode: 0, signal: null, stderr: '', stdout: '' });
    };
    expect(await readContainerEvidence(exec, { environmentPids: [] })).toContainEqual({
      source: 'systemd',
      path: '/run/systemd/container',
      status: 'present',
      value: 'accessible',
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/** Evaluate the exact machine selector embedded in the reader's command. */
async function genericSelector(script: string, machine?: string): Promise<boolean> {
  const selector = script.split(' my $flags =')[0];
  if (!selector || selector === script) throw new Error('reader selector not found');
  const simulated = machine
    ? selector
        .replace('POSIX::uname()', `("Linux", "", "", "", "${machine}")`)
        .replace('$^O eq "linux"', '1')
    : selector;
  const result = await createLocalExec()({
    command: 'perl',
    args: ['-e', `${simulated} exit($generic ? 0 : 1);`],
  });
  return result.exitCode === 0;
}

it('uses the reader selector to gate generic machine cases', async () => {
  let script = '';
  const exec: Exec = (request) => {
    if (request.args?.at(-1) === '/run/systemd/container') script = request.args[2] ?? '';
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stderr: '',
      stdout:
        request.command === 'find' && request.args?.at(-2) === 'container'
          ? '/run/systemd/container\n'
          : '',
    });
  };
  await readContainerEvidence(exec, { environmentPids: [] });
  expect(await genericSelector(script, 'ppc64le')).toBe(false);
  expect(await genericSelector(script, 'aarch64_be')).toBe(true);
  expect(await genericSelector(script, 's390')).toBe(true);
});

it.skipIf(process.platform !== 'linux' || process.getuid?.() === 0)(
  'reads a marker through a search-only ancestor',
  async ({ skip }) => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), 'reader-search-'));
    try {
      const parent = join(dir, 'parent');
      await mkdir(parent);
      await writeFile(join(parent, 'marker'), 'accessible');
      await chmod(parent, 0o311);
      await expect(readdir(parent)).rejects.toThrow();
      expect(await readFile(join(parent, 'marker'), 'utf8')).toBe('accessible');
      const local = createLocalExec();
      // Verify the executor's flag ABI independently of the reader's machine selector.
      const probe = await local({
        command: 'perl',
        args: [
          '-MFcntl=:DEFAULT',
          '-e',
          'sysopen(my $d, $ARGV[0], 010000000) or exit 1; my $flags = fcntl($d, F_GETFL, 0); defined($flags) && ($flags & 010000000) or exit 1;',
          parent,
        ],
      });
      if (probe.exitCode !== 0) skip();
      const selection: { generic: boolean } = { generic: false };
      const exec: Exec = (request) => {
        if (request.command === 'find')
          return Promise.resolve({
            exitCode: 0,
            signal: null,
            stderr: '',
            stdout: request.args?.at(-2) === 'container' ? '/run/systemd/container\n' : '',
          });
        if (request.args?.at(-1) === '/run/systemd/container') {
          const args = request.args;
          return genericSelector(args[2] ?? '').then((selected) => {
            selection.generic = selected;
            return local({
              ...request,
              args: [...args.slice(0, 2), args[2] ?? '', join(parent, 'marker')],
            });
          });
        }
        return Promise.resolve({ exitCode: 0, signal: null, stderr: '', stdout: '' });
      };
      const evidence = await readContainerEvidence(exec, { environmentPids: [] });
      if (!selection.generic) skip();
      expect(evidence).toContainEqual({
        source: 'systemd',
        path: '/run/systemd/container',
        status: 'present',
        value: 'accessible',
      });
    } finally {
      await chmod(join(dir, 'parent'), 0o700);
      await rm(dir, { recursive: true, force: true });
    }
  },
);

it('snapshots targets before the first asynchronous probe', async () => {
  let release: (() => void) | undefined;
  const paths: string[] = [];
  const exec: Exec = async (request) => {
    paths.push(request.args?.at(-1) ?? '');
    if (paths.length === 1)
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    return { exitCode: 0, signal: null, stdout: '', stderr: '' };
  };
  const options: { environmentPids: bigint[]; mountInfoPid: bigint } = {
    environmentPids: [42n],
    mountInfoPid: 42n,
  };
  const pending = readContainerEvidence(exec, options);
  options.environmentPids[0] = 43n;
  options.mountInfoPid = 43n;
  release?.();
  await pending;
  expect(paths).toContain('/proc/42/environ');
  expect(paths).toContain('/proc/42/mountinfo');
  expect(paths).not.toContain('/proc/43/environ');
  expect(paths).not.toContain('/proc/43/mountinfo');
});

it('propagates cancellation after the final source settles', async () => {
  const reason = new Error('cancelled after settlement');
  const controller = new AbortController();
  const exec: Exec = (request) => {
    if (request.args?.at(-1) === '/proc/meminfo')
      queueMicrotask(() => {
        queueMicrotask(() => {
          controller.abort(reason);
        });
      });
    return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
  };
  await expect(
    readNodeSources(exec, {
      wallClockMs: () => 0,
      monotonicClockNs: () => 0n,
      signal: controller.signal,
    }),
  ).rejects.toBe(reason);
});

it('reads only a regular systemd marker without following a symlink', async () => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'reader-marker-'));
  try {
    const file = join(dir, 'marker');
    const link = join(dir, 'link');
    await writeFile(file, 'test\n');
    await symlink(file, link);
    let target = file;
    const local = createLocalExec();
    const exec: Exec = (request) => {
      if (request.command === 'find')
        return Promise.resolve({
          exitCode: 0,
          signal: null,
          stderr: '',
          stdout: request.args?.at(-2) === 'container' ? '/run/systemd/container\n' : '',
        });
      if (request.args?.at(-1) === '/run/systemd/container')
        return local({ ...request, args: [...(request.args ?? []).slice(0, -1), target] });
      return Promise.resolve({ exitCode: 0, signal: null, stderr: '', stdout: '' });
    };
    expect(await readContainerEvidence(exec, { environmentPids: [] })).toContainEqual({
      source: 'systemd',
      path: '/run/systemd/container',
      status: 'present',
      value: 'test\n',
    });
    target = link;
    expect(await readContainerEvidence(exec, { environmentPids: [] })).toContainEqual({
      source: 'systemd',
      path: '/run/systemd/container',
      status: 'unknown',
    });
    const parent = join(dir, 'parent');
    await mkdir(parent);
    await writeFile(join(parent, 'marker'), 'redirected');
    const parentLink = join(dir, 'parent-link');
    await symlink(parent, parentLink);
    target = join(parentLink, 'marker');
    expect(await readContainerEvidence(exec, { environmentPids: [] })).toContainEqual({
      source: 'systemd',
      path: '/run/systemd/container',
      status: 'unknown',
    });
    const fifo = join(dir, 'fifo');
    expect((await local({ command: 'mkfifo', args: [fifo] })).exitCode).toBe(0);
    target = fifo;
    expect(
      await readContainerEvidence(exec, { environmentPids: [], signal: AbortSignal.timeout(2000) }),
    ).toContainEqual({
      source: 'systemd',
      path: '/run/systemd/container',
      status: 'unknown',
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it.each(['sparc64', 'ppc64le'])(
  'uses the checked readable-directory fallback for %s',
  async (machine) => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), 'reader-abi-'));
    try {
      const parent = join(dir, 'parent');
      await mkdir(parent);
      await writeFile(join(parent, 'marker'), 'readable');
      const link = join(dir, 'link');
      await symlink(parent, link);
      let target = join(parent, 'marker');
      const local = createLocalExec();
      const exec: Exec = (request) => {
        if (request.command === 'find')
          return Promise.resolve({
            exitCode: 0,
            signal: null,
            stderr: '',
            stdout: request.args?.at(-2) === 'container' ? '/run/systemd/container\n' : '',
          });
        if (request.args?.at(-1) === '/run/systemd/container') {
          const args = [...(request.args ?? [])];
          // Simulate a different executor machine and make use of generic flags fail.
          args[2] = (args[2] ?? '')
            .replace('$^O eq "linux"', '1')
            .replace('POSIX::uname()', `("Linux", "", "", "", "${machine}")`)
            .replace('010000000', 'O_WRONLY');
          args[3] = target;
          return local({ ...request, args });
        }
        return Promise.resolve({ exitCode: 0, signal: null, stderr: '', stdout: '' });
      };
      expect(await readContainerEvidence(exec, { environmentPids: [] })).toContainEqual({
        source: 'systemd',
        path: '/run/systemd/container',
        status: 'present',
        value: 'readable',
      });
      target = join(link, 'marker');
      expect(await readContainerEvidence(exec, { environmentPids: [] })).toContainEqual({
        source: 'systemd',
        path: '/run/systemd/container',
        status: 'unknown',
      });
      if (process.getuid?.() !== 0) {
        target = join(parent, 'marker');
        await chmod(parent, 0o311);
        await expect(readdir(parent)).rejects.toThrow();
        expect(await readFile(target, 'utf8')).toBe('readable');
        expect(await readContainerEvidence(exec, { environmentPids: [] })).toContainEqual({
          source: 'systemd',
          path: '/run/systemd/container',
          status: 'unknown',
        });
      }
    } finally {
      await chmod(join(dir, 'parent'), 0o700);
      await rm(dir, { recursive: true, force: true });
    }
  },
);

it('captures the original node reader signal across asynchronous reads', async () => {
  const a = new AbortController();
  const b = new AbortController();
  const reason = new Error('original abort');
  const options = { wallClockMs: () => 0, monotonicClockNs: () => 0n, signal: a.signal };
  const exec: Exec = (request) => {
    if (request.args?.at(-1) === '/proc/meminfo')
      queueMicrotask(() => {
        queueMicrotask(() => {
          options.signal = b.signal;
          a.abort(reason);
        });
      });
    return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
  };
  await expect(readNodeSources(exec, options)).rejects.toBe(reason);
});

it.each([
  ['\0', 'unavailable', []],
  ['container=known\0\0', 'partial', ['known']],
  ['container=known\0other=x\0', 'partial', ['known']],
  ['container=known\0tail', 'partial', ['known']],
  ['container=\0', 'complete', ['']],
])('validates each environment record in %j', async (stdout, status, values) => {
  const exec: Exec = (request) =>
    Promise.resolve({
      exitCode: 0,
      signal: null,
      stderr: '',
      stdout: request.args?.at(-1) === '/proc/42/environ' ? stdout : '',
    });
  expect(await readContainerEvidence(exec, { environmentPids: [42n] })).toContainEqual({
    source: 'process-env',
    path: '/proc/42/environ',
    status,
    values,
  });
});

it('filters actual environment bytes and reports failed opens', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'reader-filter-'));
  try {
    const path = join(dir, 'environment');
    await writeFile(
      path,
      'other=secret\ncontainer=no\0container=x\0container=\0container=x\0container=tail',
    );
    const local = createLocalExec();
    let input = path;
    let output = '';
    const exec: Exec = async (request) => {
      if (request.args?.at(-1) !== '/proc/42/environ')
        return { exitCode: 0, signal: null, stdout: '', stderr: '' };
      const result = await local({
        ...request,
        args: [...(request.args ?? []).slice(0, -1), input],
      });
      output = result.stdout;
      return result;
    };
    let evidence = await readContainerEvidence(exec, { environmentPids: [42n] });
    expect(output).toBe('container=x\0container=\0container=x\0');
    expect(evidence).toContainEqual({
      source: 'process-env',
      path: '/proc/42/environ',
      status: 'partial',
      values: ['x', '', 'x'],
    });
    await writeFile(path, 'other=value\0');
    evidence = await readContainerEvidence(exec, { environmentPids: [42n] });
    expect(evidence).toContainEqual({
      source: 'process-env',
      path: '/proc/42/environ',
      status: 'complete',
      values: [],
    });
    input = join(dir, 'missing');
    evidence = await readContainerEvidence(exec, { environmentPids: [42n] });
    expect(evidence).toContainEqual({
      source: 'process-env',
      path: '/proc/42/environ',
      status: 'unavailable',
      values: [],
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('samples clocks at CPU settlement before a later microtask', async () => {
  let now = 1;
  const exec: Exec = () => Promise.resolve({ exitCode: 0, signal: null, stderr: '', stdout: '' });
  const reading = readNodeSources(exec, {
    wallClockMs: () => now,
    monotonicClockNs: () => BigInt(now),
  });
  queueMicrotask(() => {
    now = 2;
  });
  expect((await reading).cpu.completedAt).toEqual({ wallMs: 1, monotonicNs: 1n });
});

it('rejects incomplete and unexpected records at the transport boundary', async () => {
  const exec: Exec = (request) =>
    Promise.resolve({
      exitCode: 0,
      signal: null,
      stderr: '',
      stdout:
        request.args?.at(-1) === '/proc/42/environ'
          ? 'container=ok\0other=secret\0container=cut'
          : request.args?.at(-1) === '/proc/self/mountinfo'
            ? 'line\nfragment'
            : '',
    });
  const evidence = await readContainerEvidence(exec, {
    environmentPids: [42n],
    mountInfoPid: 'self',
  });
  expect(evidence).toContainEqual({
    source: 'process-env',
    path: '/proc/42/environ',
    status: 'partial',
    values: ['ok'],
  });
  expect(evidence).toContainEqual({
    source: 'mountinfo',
    path: '/proc/self/mountinfo',
    status: 'partial',
    values: ['line'],
  });
});

it('retains indented CPU candidates and independently valid memory fields', async () => {
  expect(observeProcStat('\tcpu0 0 1 2 3\n cpuX 4 5 6 7\n').map((row) => row.name)).toEqual([
    'cpu0',
    'cpuX',
  ]);
  const exec: Exec = (request) =>
    Promise.resolve({
      exitCode: 1,
      signal: null,
      stderr: '',
      stdout:
        request.args?.at(-1) === '/proc/meminfo'
          ? 'SwapTotal: 0 kB\nMemTotal: bad\nMemAvailable: 1'
          : '',
    });
  const result = await readNodeSources(exec, { wallClockMs: () => 1, monotonicClockNs: () => 1n });
  expect(result.memory).toEqual({ status: 'malformed', values: { SwapTotal: 0n } });
});

it('preserves malformed, duplicate, short and surplus CPU fields in source order', () => {
  expect(observeProcStat('cpu 0 bad 2 3 4\ncpu0 1 2\ncpu0 5 6 7 8\ncpuX 1 2 3 4\n')).toEqual([
    {
      name: 'cpu',
      counters: [{ ticks: 0n }, { invalid: 'bad' }, { ticks: 2n }, { ticks: 3n }, { ticks: 4n }],
      issues: ['invalid-counter'],
    },
    { name: 'cpu0', counters: [{ ticks: 1n }, { ticks: 2n }], issues: ['short-row'] },
    {
      name: 'cpu0',
      counters: [{ ticks: 5n }, { ticks: 6n }, { ticks: 7n }, { ticks: 8n }],
      issues: ['duplicate-name'],
    },
    {
      name: 'cpuX',
      counters: [{ ticks: 1n }, { ticks: 2n }, { ticks: 3n }, { ticks: 4n }],
      issues: ['invalid-name'],
    },
  ]);
});

it('timestamps CPU receipt before dispatching memory and preserves partial CPU rows', async () => {
  const events: string[] = [];
  const exec: Exec = (request) => {
    const path = request.args?.at(-1) ?? '';
    events.push(path);
    return Promise.resolve({
      exitCode: 1,
      signal: null,
      stderr: '',
      stdout: path === '/proc/stat' ? 'cpu 0 1 2 3\ncpu0 1' : '',
    });
  };
  const result = await readNodeSources(exec, {
    wallClockMs: () => {
      events.push('wall');
      return 4;
    },
    monotonicClockNs: () => {
      events.push('monotonic');
      return 5n;
    },
  });
  expect(events).toEqual(['/proc/stat', 'wall', 'monotonic', '/proc/meminfo']);
  expect(result.cpu).toMatchObject({
    status: 'partial',
    completedAt: { wallMs: 4, monotonicNs: 5n },
    rows: [{ name: 'cpu' }],
  });
  expect(result.memory.status).toBe('unavailable');
});

it('rejects invalid selected process IDs before collecting evidence', async () => {
  let calls = 0;
  const exec: Exec = () => {
    calls++;
    throw new Error('unexpected');
  };
  await expect(readContainerEvidence(exec, { environmentPids: [0n] })).rejects.toThrow(TypeError);
  expect(calls).toBe(0);
});

it('reports an unavailable environment when the filtering helper is missing', async () => {
  const exec: Exec = (request) => {
    if (request.command === 'perl') return Promise.reject(new Error('not found'));
    return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
  };
  expect(await readContainerEvidence(exec, { environmentPids: [42n] })).toContainEqual({
    source: 'process-env',
    path: '/proc/42/environ',
    status: 'unavailable',
    values: [],
  });
});

it('observes only selected environment and mount targets', async () => {
  const paths: string[] = [];
  const exec: Exec = (request) => {
    paths.push(request.args?.at(-1) ?? '');
    return Promise.resolve({ exitCode: 0, signal: null, stderr: '', stdout: '' });
  };
  await readContainerEvidence(exec, { environmentPids: [42n] });
  expect(paths.filter((path) => path.endsWith('/environ'))).toEqual(['/proc/42/environ']);
  expect(paths.some((path) => path.endsWith('/mountinfo'))).toBe(false);
  paths.length = 0;
  await readContainerEvidence(exec, { environmentPids: [], mountInfoPid: 'self' });
  expect(paths.filter((path) => path.endsWith('/environ'))).toEqual([]);
  expect(paths.filter((path) => path.endsWith('/mountinfo'))).toEqual(['/proc/self/mountinfo']);
  paths.length = 0;
  await readContainerEvidence(exec, { environmentPids: [1n], mountInfoPid: 42n });
  expect(paths.filter((path) => path.endsWith('/environ'))).toEqual(['/proc/1/environ']);
  expect(paths.filter((path) => path.endsWith('/mountinfo'))).toEqual(['/proc/42/mountinfo']);
});

it('propagates cancellation after the final evidence collection settles', async () => {
  const controller = new AbortController();
  const reason = new Error('cancelled');
  const exec: Exec = (request) => {
    if (request.args?.at(-1) === '/proc/self/mountinfo') {
      queueMicrotask(() => {
        queueMicrotask(() => {
          controller.abort(reason);
        });
      });
    }
    return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
  };
  await expect(
    readContainerEvidence(exec, {
      environmentPids: [],
      mountInfoPid: 'self',
      signal: controller.signal,
    }),
  ).rejects.toBe(reason);
});

it('preserves complete filtered environment records from a partial read', async () => {
  const exec: Exec = (request) => {
    const args = request.args ?? [];
    const environment = args.some((arg) => arg.includes('/proc/42/environ'));
    if (environment) expect(request.command).not.toBe('cat');
    return Promise.resolve({
      exitCode: environment ? 1 : 0,
      signal: null,
      stderr: '',
      stdout: environment ? 'container=one\0container=two\0container=trunc' : '',
    });
  };
  const result = await readContainerEvidence(exec, { environmentPids: [42n] });
  expect(result).toContainEqual({
    source: 'process-env',
    path: '/proc/42/environ',
    status: 'partial',
    values: ['one', 'two'],
  });
  expect(result).toContainEqual({
    source: 'cgroup',
    path: '/proc/1/cgroup',
    status: 'complete',
    values: [],
  });
});

it('retains CPU evidence when memory is malformed and propagates cancellation', async () => {
  const exec: Exec = (request) =>
    Promise.resolve({
      exitCode: 0,
      signal: null,
      stderr: '',
      stdout: request.args?.at(-1) === '/proc/stat' ? 'cpu 0 1 2 3\n' : 'MemTotal: bad\n',
    });
  const clocks = { wallClockMs: () => 1, monotonicClockNs: () => 2n };
  const result = await readNodeSources(exec, clocks);
  expect(result.cpu.rows).toHaveLength(1);
  expect(result.memory.status).toBe('malformed');
  const controller = new AbortController();
  controller.abort(new Error('cancelled'));
  await expect(readNodeSources(exec, { ...clocks, signal: controller.signal })).rejects.toThrow(
    'cancelled',
  );
});

it('rejects malformed RSS while accepting a truncated process record', () => {
  const tail = '1 0 0 0 0 0 0 0 0 0 7 9 0 0 0 0 0 0 99';
  expect(parseProcPidStat(`42 (x) S ${tail}`).rssPages).toBeUndefined();
  expect(() => parseProcPidStat(`42 (x) S ${tail} 0 bad`)).toThrow();
});

it('reports unreadable sources and preserves complete mountinfo records', async () => {
  const exec: Exec = (request) => {
    const path = request.args?.at(-1) ?? '';
    if (path === '/proc/1/environ') return Promise.reject(new Error('denied'));
    if (path === '/proc/self/mountinfo')
      return Promise.resolve({
        exitCode: 1,
        signal: null,
        stderr: '',
        stdout: '1 2 0:1 / /a\\040b rw - tmpfs tmpfs rw\npartial',
      });
    if (request.command === 'find')
      return Promise.resolve({ exitCode: 1, signal: null, stderr: '', stdout: '' });
    return Promise.resolve({ exitCode: 0, signal: null, stderr: '', stdout: '' });
  };
  const evidence = await readContainerEvidence(exec, {
    environmentPids: [1n],
    mountInfoPid: 'self',
  });
  expect(evidence).toContainEqual({ source: 'sentinel', path: '/.dockerenv', status: 'unknown' });
  expect(evidence).toContainEqual({
    source: 'process-env',
    path: '/proc/1/environ',
    status: 'unavailable',
    values: [],
  });
  expect(evidence).toContainEqual({
    source: 'mountinfo',
    path: '/proc/self/mountinfo',
    status: 'partial',
    values: ['1 2 0:1 / /a\\040b rw - tmpfs tmpfs rw'],
  });
});

it('keeps duplicate and empty NUL-framed environment values', async () => {
  const exec: Exec = (request) =>
    Promise.resolve({
      exitCode: 0,
      signal: null,
      stderr: '',
      stdout:
        request.args?.at(-1) === '/proc/1/environ' ? 'container=x\0container=\0container=x\0' : '',
    });
  const evidence = await readContainerEvidence(exec, { environmentPids: [1n] });
  expect(evidence.filter((item) => item.path === '/proc/1/environ')).toEqual([
    { source: 'process-env', path: '/proc/1/environ', status: 'complete', values: ['x', '', 'x'] },
  ]);
});

it('exposes process user and system ticks and optional signed RSS pages', () => {
  const row = '42 (a (b)) S 1 0 0 0 0 0 0 0 0 0 7 9 0 0 0 0 0 0 99 123 -2';
  expect(parseProcPidStat(row)).toMatchObject({
    userTicks: 7n,
    systemTicks: 9n,
    startTime: 99n,
    rssPages: -2n,
  });
});
