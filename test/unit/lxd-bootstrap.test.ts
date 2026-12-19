/** Bootstrap must not initialize a daemon from an ambiguous or unsupported preseed. */
import { expect, it } from 'vitest';
import { bootstrapLxd } from '../../src/lxd/bootstrap.js';
import type { Exec, ExecRequest } from '../../src/exec.js';

it.each([
  ['duplicate keys', 'storage_pools: []\nstorage_pools: []\n'],
  ['cluster configuration', 'cluster:\n  enabled: true\nstorage_pools: []\n'],
  ['no explicit pool', 'config: {}\n'],
])('refuses %s before any host command', async (_description, preseed) => {
  const requests: ExecRequest[] = [];
  const rootExec: Exec = (request) => {
    requests.push(request);
    throw new Error('Unexpected host command');
  };
  const result = await bootstrapLxd({
    rootExec,
    snapd: { kind: 'require-present' },
    channel: '5.21/stable',
    preseed,
    exclusiveInitialization: true,
    readyTimeoutSeconds: 60,
  }).catch(() => undefined);
  expect(result?.some((outcome) => outcome.status === 'changed')).not.toBe(true);
  expect(requests).toEqual([]);
});

it('passes the preseed on stdin and reports uncertainty when the host response is lost', async () => {
  const calls: ExecRequest[] = [];
  const rootExec: Exec = (request) => {
    calls.push(request);
    throw new Error('reply lost');
  };
  const result = await bootstrapLxd({
    rootExec,
    snapd: { kind: 'require-present' },
    channel: '5.21/stable',
    preseed: 'storage_pools: [{name: pool, driver: dir}]',
    exclusiveInitialization: true,
    readyTimeoutSeconds: 60,
  });
  expect(calls).toHaveLength(1);
  expect(calls[0]?.args?.join(' ')).not.toContain('storage_pools:');
  expect(calls[0]?.stdin).toBeDefined();
  expect(result[0]).toMatchObject({ status: 'unverified', mayHaveChanged: true });
  expect(result[1]).toMatchObject({ step: 'install', status: 'unverified', mayHaveChanged: true });
  expect(result[3]).toMatchObject({
    step: 'initialize',
    status: 'unverified',
    mayHaveChanged: true,
  });
  expect(result[4]).toMatchObject({
    step: 'membership',
    status: 'skipped',
    reason: 'not-requested',
  });
});
