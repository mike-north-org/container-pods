/** A host deadline bounds waiting even when a command ignores termination. */
import { expect, it, vi } from 'vitest';
import type { Exec, ExecRequest } from '../../src/exec.js';
import {
  bootstrapDeadline,
  BootstrapDeadlineBeforeDispatch,
} from '../../src/lxd/bootstrap-deadline.js';
import { ensureBootstrapMembership } from '../../src/lxd/bootstrap-membership.js';
import { createLocalExec } from '../../src/exec.js';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

it('signals a stalled command and refuses subsequent commands', async () => {
  vi.useFakeTimers();
  try {
    const requests: ExecRequest[] = [];
    const exec: Exec = (request) => {
      requests.push(request);
      return new Promise(() => {});
    };
    const deadline = bootstrapDeadline(exec, 1);
    const pending = deadline.exec({ command: 'stalled' });
    const rejected = expect(pending).rejects.toThrow('Host deadline expired');
    await vi.advanceTimersByTimeAsync(1000);
    await rejected;
    expect(requests[0]?.signal?.aborted).toBe(true);
    expect(requests[0]?.killProcessGroup).toBe(true);
    await expect(deadline.exec({ command: 'later' })).rejects.toThrow('Host deadline expired');
    expect(requests).toHaveLength(1);
    deadline.close();
  } finally {
    vi.useRealTimers();
  }
});

it('forwards worker termination to the active process group without a deadline', async () => {
  const controller = new AbortController();
  let request: ExecRequest | undefined;
  const exec: Exec = (value) => {
    request = value;
    return new Promise(() => {});
  };
  const deadline = bootstrapDeadline(exec, undefined, controller.signal);
  const pending = deadline.exec({ command: 'stalled' });
  const rejected = expect(pending).rejects.toThrow('Worker terminated');
  controller.abort();
  await rejected;
  expect(request?.signal?.aborted).toBe(true);
  expect(request?.killProcessGroup).toBe(true);
  deadline.close();
});

it('bounds a stalled membership write and preserves its uncertainty', async () => {
  vi.useFakeTimers();
  try {
    const calls: string[] = [];
    const exec: Exec = (request) => {
      calls.push(request.command);
      if (request.command === 'usermod') return new Promise(() => {});
      let stdout = '';
      if (request.command === 'getent')
        stdout = request.args?.includes('passwd')
          ? 'worker:x:1001:1001::/home/worker:/bin/sh\n'
          : 'lxd:x:125:\n';
      if (request.command === 'stat') stdout = 'c1ff:125\n';
      if (request.command === 'id') stdout = '1001\n';
      return Promise.resolve({ exitCode: 0, signal: null, stdout, stderr: '' });
    };
    const deadline = bootstrapDeadline(exec, 1);
    const pending = ensureBootstrapMembership(deadline.exec, { account: 'worker', group: 'lxd' });
    await vi.advanceTimersByTimeAsync(1000);
    expect((await pending).outcome).toMatchObject({ status: 'unverified', mayHaveChanged: true });
    expect(calls.at(-1)).toBe('usermod');
    deadline.close();
  } finally {
    vi.useRealTimers();
  }
});

it('does not claim a membership write that the deadline refused', async () => {
  const exec: Exec = (request) => {
    if (request.command === 'usermod') throw new BootstrapDeadlineBeforeDispatch();
    let stdout = '';
    if (request.command === 'getent')
      stdout = request.args?.includes('passwd')
        ? 'worker:x:1001:1001::/home/worker:/bin/sh\n'
        : 'lxd:x:125:\n';
    if (request.command === 'stat') stdout = 'c1ff:125\n';
    if (request.command === 'id') stdout = '1001\n';
    return Promise.resolve({ exitCode: 0, signal: null, stdout, stderr: '' });
  };
  expect(
    (await ensureBootstrapMembership(exec, { account: 'worker', group: 'lxd' })).outcome,
  ).toMatchObject({ status: 'failed', mayHaveChanged: false });
});

it('does not expire a large valid duration early', async () => {
  vi.useFakeTimers();
  try {
    const deadline = bootstrapDeadline(
      () => Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' }),
      3_000_000,
    );
    await vi.advanceTimersByTimeAsync(1000);
    await expect(deadline.exec({ command: 'read' })).resolves.toMatchObject({ exitCode: 0 });
    deadline.close();
  } finally {
    vi.useRealTimers();
  }
});

it('refuses a new command when the deadline elapsed before the timer callback', async () => {
  vi.useFakeTimers();
  try {
    const exec = vi.fn<Exec>();
    const deadline = bootstrapDeadline(exec, 1);
    vi.setSystemTime(Date.now() + 2000);
    vi.spyOn(performance, 'now').mockReturnValue(2000);
    await expect(deadline.exec({ command: 'late' })).rejects.toThrow('Host deadline expired');
    expect(exec).not.toHaveBeenCalled();
    deadline.close();
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

it('never dispatches a write after the deadline has expired', async () => {
  vi.useFakeTimers();
  try {
    const exec = vi.fn<Exec>();
    const deadline = bootstrapDeadline(exec, 1);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(deadline.exec({ command: 'usermod' })).rejects.toThrow('Host deadline expired');
    expect(exec).not.toHaveBeenCalled();
    deadline.close();
  } finally {
    vi.useRealTimers();
  }
});

it('returns promptly when a real command ignores SIGTERM', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'bootstrap-deadline-'));
  const marker = join(directory, 'signal');
  const deadline = bootstrapDeadline(createLocalExec(), 0.5);
  const started = performance.now();
  try {
    await expect(
      deadline.exec({
        command: process.execPath,
        args: [
          '-e',
          "process.on('SIGTERM', () => require('fs').writeFileSync(process.argv[1], 'received')); setTimeout(() => process.exit(0), 1200)",
          marker,
        ],
      }),
    ).rejects.toThrow('Host deadline expired');
    expect(performance.now() - started).toBeLessThan(1100);
    await vi.waitFor(async () => {
      expect(await readFile(marker, 'utf8')).toBe('received');
    });
  } finally {
    deadline.close();
    await rm(directory, { recursive: true, force: true });
  }
});
