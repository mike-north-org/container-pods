/** The privileged host receives detached data and exact preseed bytes. */
import { expect, it } from 'vitest';
import type { Exec } from '../../src/exec.js';
import { validateBootstrapOptions } from '../../src/lxd/bootstrap-options.js';
import {
  encodeBootstrapHostInput,
  decodeBootstrapHostInput,
  decodeBootstrapHostResult,
} from '../../src/lxd/bootstrap-wire.js';

it('round-trips preseed bytes and caller choices without serializing executors', () => {
  const rootExec: Exec = () => {
    throw new Error('unexpected');
  };
  const options = validateBootstrapOptions({
    rootExec,
    snapd: { kind: 'apt', updatePackageIndex: false },
    channel: '5.21/stable',
    preseed: new TextEncoder().encode('storage_pools: [{name: pool, driver: dir}]\n'),
    exclusiveInitialization: true,
    readyTimeoutSeconds: 30,
    hostTimeoutSeconds: 120,
    membership: { account: 'worker', group: 'lxd' },
    accessExec: rootExec,
  });
  const encoded = encodeBootstrapHostInput(options);
  expect(encoded).not.toContain('rootExec');
  expect(encoded).not.toContain('accessExec');
  const decoded = decodeBootstrapHostInput(encoded);
  expect(decoded.accessRequested).toBe(true);
  expect(decoded.hostTimeoutSeconds).toBe(120);
  expect(decoded.preseed.bytes).toEqual(options.preseed.bytes);
  expect(decoded.preseed.storagePools).toEqual(options.preseed.storagePools);
  expect(decoded.membership).toEqual(options.membership);
});

it('revalidates a worker deadline received over the wire', () => {
  const rootExec: Exec = () => {
    throw new Error('unexpected');
  };
  const input = JSON.parse(
    encodeBootstrapHostInput(
      validateBootstrapOptions({
        rootExec,
        snapd: { kind: 'require-present' },
        channel: '5.21/stable',
        preseed: 'storage_pools: [{name: pool, driver: dir}]',
        exclusiveInitialization: true,
        readyTimeoutSeconds: 30,
      }),
    ),
  ) as Record<string, unknown>;
  input.hostTimeoutSeconds = -1;
  expect(() => decodeBootstrapHostInput(JSON.stringify(input))).toThrow(TypeError);
  delete input.hostTimeoutSeconds;
  input.lockWaitSeconds = -1;
  expect(() => decodeBootstrapHostInput(JSON.stringify(input))).toThrow(TypeError);
});

it('accepts a complete ordered failure report', () => {
  const report = {
    outcomes: [
      { step: 'snapd', status: 'failed', reason: 'read-failed', mayHaveChanged: false },
      { step: 'install', status: 'skipped', reason: 'blocked' },
      { step: 'ready', status: 'skipped', reason: 'blocked' },
      { step: 'initialize', status: 'skipped', reason: 'blocked' },
      { step: 'membership', status: 'skipped', reason: 'not-requested' },
      { step: 'verify-access', status: 'skipped', reason: 'not-requested' },
    ],
  };
  expect(decodeBootstrapHostResult(JSON.stringify(report))).toEqual(report);
});

it.each([
  '{"outcomes":[]}',
  '{"outcomes":[{"step":"snapd","status":"changed","evidence":{"kind":"daemon","version":"1"}}]}',
  '{"outcomes":[{"step":"snapd","status":"failed","reason":"made-up","mayHaveChanged":false}]}',
])('rejects incomplete or malformed reports', (value) => {
  expect(() => decodeBootstrapHostResult(value)).toThrow(TypeError);
});

it('rejects a successful access check after membership was skipped', () => {
  const report = {
    outcomes: [
      { step: 'snapd', status: 'already-satisfied', evidence: { kind: 'snapd', version: '2' } },
      {
        step: 'install',
        status: 'already-satisfied',
        evidence: { kind: 'snap', channel: '5.21/stable', revision: '1' },
      },
      {
        step: 'ready',
        status: 'already-satisfied',
        evidence: { kind: 'daemon', version: '5.21.0' },
      },
      {
        step: 'initialize',
        status: 'already-satisfied',
        evidence: { kind: 'initialization', verifiedResources: ['storage-pool:pool'] },
      },
      { step: 'membership', status: 'skipped', reason: 'not-requested' },
      {
        step: 'verify-access',
        status: 'already-satisfied',
        evidence: { kind: 'access', account: 'worker', group: 'lxd' },
      },
    ],
  };
  expect(() => decodeBootstrapHostResult(JSON.stringify(report))).toThrow(TypeError);
});

it('rejects unexpected fields that are not part of safe evidence', () => {
  const report = {
    outcomes: [
      {
        step: 'snapd',
        status: 'failed',
        reason: 'read-failed',
        mayHaveChanged: false,
        detail: 'unverified data',
      },
      ...['install', 'ready', 'initialize', 'membership', 'verify-access'].map((step) => ({
        step,
        status: 'skipped',
        reason: 'blocked',
      })),
    ],
  };
  expect(() => decodeBootstrapHostResult(JSON.stringify(report))).toThrow(TypeError);
});

it('refuses corrupted input rather than inventing preseed bytes', () => {
  expect(() => decodeBootstrapHostInput('{"preseed":"%%%"}')).toThrow(TypeError);
});
