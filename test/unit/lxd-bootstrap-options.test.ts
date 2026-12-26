/** Invalid bootstrap inputs must be refused before invoking a privileged executor. */
import { expect, it } from 'vitest';
import type { Exec } from '../../src/exec.js';
import {
  validateBootstrapOptions,
  type LxdBootstrapOptions,
} from '../../src/lxd/bootstrap-options.js';

const rootExec: Exec = () => {
  throw new Error('unexpected execution');
};
const valid: LxdBootstrapOptions = {
  rootExec,
  snapd: { kind: 'require-present' },
  channel: '5.21/stable',
  preseed: 'storage_pools: [{name: pool, driver: dir}]',
  exclusiveInitialization: true,
  readyTimeoutSeconds: 60,
};

it('accepts explicit inputs and snapshots the preseed', () => {
  const input = new TextEncoder().encode(valid.preseed as string);
  const result = validateBootstrapOptions({ ...valid, preseed: input });
  input.fill(0);
  expect(new TextDecoder().decode(result.preseed.bytes)).toContain('pool');
});

it('accepts zero lock wait and a large finite host deadline', () => {
  const options = validateBootstrapOptions({
    ...valid,
    lockWaitSeconds: 0,
    hostTimeoutSeconds: 3_000_000,
  });
  expect(options.lockWaitSeconds).toBe(0);
  expect(options.hostTimeoutSeconds).toBe(3_000_000);
});

it.each([
  { channel: '-danger' },
  { channel: 'stable' },
  { channel: '5.21' },
  { channel: 'latest/unknown' },
  { channel: 'latest/stable/' },
  { channel: 'latest/stable\nother' },
  { readyTimeoutSeconds: 0 },
  { readyTimeoutSeconds: Infinity },
  { lockWaitSeconds: -1 },
  { lockWaitSeconds: Infinity },
  { lockWaitSeconds: '1' },
  { lockWaitSeconds: NaN },
  { hostTimeoutSeconds: 0 },
  { hostTimeoutSeconds: NaN },
  { hostTimeoutSeconds: '1' },
  { hostTimeoutSeconds: Infinity },
  { exclusiveInitialization: false },
  { membership: { account: '-root', group: 'lxd' } },
  { membership: { account: 'user', group: '' } },
  { accessExec: rootExec },
])('rejects invalid options before execution', (change) => {
  expect(() => validateBootstrapOptions({ ...valid, ...change } as LxdBootstrapOptions)).toThrow(
    TypeError,
  );
});

it.each(['latest/stable', '5.21/candidate/branch', '6/beta', 'latest/edge'])(
  'accepts an exact channel %s',
  (channel) => {
    expect(validateBootstrapOptions({ ...valid, channel }).channel).toBe(channel);
  },
);
