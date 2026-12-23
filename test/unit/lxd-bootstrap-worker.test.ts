/** The host worker validates its input before it invokes host commands. */
import { expect, it } from 'vitest';
import type { Exec } from '../../src/exec.js';
import { validateBootstrapOptions } from '../../src/lxd/bootstrap-options.js';
import {
  encodeBootstrapHostInput,
  decodeBootstrapHostResult,
} from '../../src/lxd/bootstrap-wire.js';
import { executeBootstrapWorker } from '../../src/lxd/bootstrap-worker.js';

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
