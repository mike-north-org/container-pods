/** The host worker validates its input before it invokes host commands. */
import { expect, it, vi } from 'vitest';
import type { Exec } from '../../src/exec.js';
import { validateBootstrapOptions } from '../../src/lxd/bootstrap-options.js';
import {
  encodeBootstrapHostInput,
  decodeBootstrapHostResult,
} from '../../src/lxd/bootstrap-wire.js';
import { executeBootstrapWorker } from '../../src/lxd/bootstrap-worker.js';

it('reports a timed out read without claiming a change', async () => {
  vi.useFakeTimers();
  try {
    const exec: Exec = () => new Promise(() => {});
    const options = validateBootstrapOptions({
      rootExec: exec,
      snapd: { kind: 'require-present' },
      channel: '5.21/stable',
      preseed: 'storage_pools: [{name: pool, driver: dir}]',
      exclusiveInitialization: true,
      readyTimeoutSeconds: 60,
      hostTimeoutSeconds: 1,
    });
    const pending = executeBootstrapWorker(encodeBootstrapHostInput(options), exec, {}, () => {
      throw new Error('unexpected');
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(decodeBootstrapHostResult(await pending).outcomes[0]).toMatchObject({
      status: 'failed',
      reason: 'timed-out',
      mayHaveChanged: false,
    });
  } finally {
    vi.useRealTimers();
  }
});

it('exits without a report when terminated during a host command', async () => {
  const controller = new AbortController();
  let requestSignal: AbortSignal | undefined;
  const exec: Exec = (request) => {
    requestSignal = request.signal;
    return new Promise(() => {});
  };
  const options = validateBootstrapOptions({
    rootExec: exec,
    snapd: { kind: 'require-present' },
    channel: '5.21/stable',
    preseed: 'storage_pools: [{name: pool, driver: dir}]',
    exclusiveInitialization: true,
    readyTimeoutSeconds: 60,
  });
  const pending = executeBootstrapWorker(
    encodeBootstrapHostInput(options),
    exec,
    {},
    () => {
      throw new Error('unexpected');
    },
    controller.signal,
  );
  controller.abort();
  await expect(pending).rejects.toThrow('Worker terminated');
  expect(requestSignal?.aborted).toBe(true);
});

it('reports uncertain effects when apt installation exceeds the deadline', async () => {
  vi.useFakeTimers();
  try {
    const calls: string[] = [];
    const exec: Exec = (request) => {
      calls.push(request.command);
      if (request.command === 'apt-get') return new Promise(() => {});
      return Promise.resolve({
        exitCode: request.command === 'curl' ? 1 : 0,
        signal: null,
        stdout: request.command === 'dpkg-query' ? 'other\tinstall ok installed\n' : '',
        stderr: '',
      });
    };
    const options = validateBootstrapOptions({
      rootExec: exec,
      snapd: { kind: 'apt', updatePackageIndex: false },
      channel: '5.21/stable',
      preseed: 'storage_pools: [{name: pool, driver: dir}]',
      exclusiveInitialization: true,
      readyTimeoutSeconds: 60,
      hostTimeoutSeconds: 1,
    });
    const pending = executeBootstrapWorker(encodeBootstrapHostInput(options), exec, {}, () => {
      throw new Error('unexpected');
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(decodeBootstrapHostResult(await pending).outcomes[0]).toMatchObject({
      status: 'unverified',
      reason: 'timed-out',
      mayHaveChanged: true,
    });
    expect(calls).toEqual(['curl', 'dpkg-query', 'apt-get']);
  } finally {
    vi.useRealTimers();
  }
});

it('preserves snapd evidence when snap installation times out', async () => {
  vi.useFakeTimers();
  try {
    const calls: string[] = [];
    const exec: Exec = (request) => {
      calls.push(request.command);
      if (request.command === 'snap') return new Promise(() => {});
      const systemInfo = request.args?.includes('http://./v2/system-info');
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stderr: '',
        stdout: systemInfo
          ? JSON.stringify({ type: 'sync', 'status-code': 200, result: { version: '2.65' } })
          : JSON.stringify({ type: 'sync', 'status-code': 200, result: [] }),
      });
    };
    const options = validateBootstrapOptions({
      rootExec: exec,
      snapd: { kind: 'require-present' },
      channel: '5.21/stable',
      preseed: 'storage_pools: [{name: pool, driver: dir}]',
      exclusiveInitialization: true,
      readyTimeoutSeconds: 60,
      hostTimeoutSeconds: 1,
    });
    const pending = executeBootstrapWorker(encodeBootstrapHostInput(options), exec, {}, () => {
      throw new Error('unexpected');
    });
    await vi.advanceTimersByTimeAsync(1000);
    const outcomes = decodeBootstrapHostResult(await pending).outcomes;
    expect(outcomes[0]).toMatchObject({
      status: 'already-satisfied',
      evidence: { version: '2.65' },
    });
    expect(outcomes[1]).toMatchObject({
      status: 'unverified',
      reason: 'timed-out',
      mayHaveChanged: true,
    });
    expect(calls).toEqual(['curl', 'curl', 'snap']);
  } finally {
    vi.useRealTimers();
  }
});

it('does not claim a change when the deadline passes immediately before snap dispatch', async () => {
  vi.useFakeTimers();
  try {
    const now = vi.spyOn(performance, 'now');
    let reads = 0;
    const exec: Exec = (request) => {
      if (request.command !== 'curl') throw new Error('unexpected write');
      reads++;
      if (reads === 2) now.mockReturnValue(2000);
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stderr: '',
        stdout:
          reads === 1
            ? JSON.stringify({ type: 'sync', 'status-code': 200, result: { version: '2.65' } })
            : JSON.stringify({ type: 'sync', 'status-code': 200, result: [] }),
      });
    };
    now.mockReturnValue(0);
    const options = validateBootstrapOptions({
      rootExec: exec,
      snapd: { kind: 'require-present' },
      channel: '5.21/stable',
      preseed: 'storage_pools: [{name: pool, driver: dir}]',
      exclusiveInitialization: true,
      readyTimeoutSeconds: 60,
      hostTimeoutSeconds: 1,
    });
    const output = await executeBootstrapWorker(encodeBootstrapHostInput(options), exec, {}, () => {
      throw new Error('unexpected');
    });
    expect(decodeBootstrapHostResult(output).outcomes[1]).toMatchObject({
      status: 'failed',
      reason: 'timed-out',
      mayHaveChanged: false,
    });
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

it('reports a failed prerequisite as a complete ordered host result', async () => {
  const exec: Exec = () => Promise.resolve({ exitCode: 1, signal: null, stdout: '', stderr: '' });
  const options = validateBootstrapOptions({
    rootExec: exec,
    snapd: { kind: 'require-present' },
    channel: '5.21/stable',
    preseed: 'storage_pools: [{name: pool, driver: dir}]',
    exclusiveInitialization: true,
    readyTimeoutSeconds: 60,
  });
  const output = await executeBootstrapWorker(encodeBootstrapHostInput(options), exec, {}, () => {
    throw new Error('unexpected');
  });
  expect(decodeBootstrapHostResult(output).outcomes.map((outcome) => outcome.status)).toEqual([
    'failed',
    'skipped',
    'skipped',
    'skipped',
    'skipped',
    'skipped',
  ]);
});

it('leaves host commands unbounded when no host limit is supplied', async () => {
  const requests: import('../../src/exec.js').ExecRequest[] = [];
  const exec: Exec = (request) => {
    requests.push(request);
    return Promise.resolve({ exitCode: 1, signal: null, stdout: '', stderr: '' });
  };
  const options = validateBootstrapOptions({
    rootExec: exec,
    snapd: { kind: 'require-present' },
    channel: '5.21/stable',
    preseed: 'storage_pools: [{name: pool, driver: dir}]',
    exclusiveInitialization: true,
    readyTimeoutSeconds: 60,
  });
  await executeBootstrapWorker(encodeBootstrapHostInput(options), exec, {}, () => {
    throw new Error('unexpected');
  });
  expect(requests).toHaveLength(1);
  expect(requests[0]?.killProcessGroup).toBeUndefined();
  expect(requests[0]?.signal).toBeUndefined();
});

it('does not dispatch on malformed input', async () => {
  let called = false;
  const exec: Exec = () => {
    called = true;
    throw new Error('unexpected');
  };
  await expect(
    executeBootstrapWorker('{broken', exec, {}, () => {
      throw new Error('unexpected');
    }),
  ).rejects.toThrow(TypeError);
  expect(called).toBe(false);
});

it('preserves conflict differences through the host report and rejects malformed evidence', () => {
  const report = {
    outcomes: [
      { step: 'snapd', status: 'already-satisfied', evidence: { kind: 'snapd', version: '1' } },
      {
        step: 'install',
        status: 'changed',
        evidence: { kind: 'snap', channel: 'stable', revision: '1' },
      },
      {
        step: 'ready',
        status: 'already-satisfied',
        evidence: { kind: 'daemon', version: '6.10.0' },
      },
      {
        step: 'initialize',
        status: 'conflict',
        reason: 'existing-state',
        mayHaveChanged: false,
        evidence: {
          kind: 'pristine-mismatch',
          differences: [{ path: '/config/key', observed: 'string', expected: 'missing' }],
        },
      },
      { step: 'membership', status: 'skipped', reason: 'not-requested' },
      { step: 'verify-access', status: 'skipped', reason: 'not-requested' },
    ],
  };
  expect(decodeBootstrapHostResult(JSON.stringify(report)).outcomes).toEqual(report.outcomes);
  const malformed = JSON.stringify(report).replace('"expected":"missing"', '"expected":null');
  expect(() => decodeBootstrapHostResult(malformed)).toThrow(TypeError);
});
