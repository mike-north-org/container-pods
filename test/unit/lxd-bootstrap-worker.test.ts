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
