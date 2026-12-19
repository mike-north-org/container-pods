import { expect, it } from 'vitest';
import {
  readRootVolumeIdentity,
  rootVolumePool,
  volumeIdentity,
} from '../../src/lxd/volume-identity.js';
import type { ExecRequest } from '../../src/exec.js';
import { createLxdDriver } from '../../src/lxd-driver.js';

it('reports the root volume UUID instead of the archived instance UUID', async () => {
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: (request) => {
      if (request.args?.includes('list'))
        return Promise.resolve({
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify([
            {
              name: 'pod',
              type: 'container',
              status: 'Stopped',
              config: { 'volatile.uuid': 'archived' },
              expanded_devices: { root: { type: 'disk', path: '/', pool: 'p' } },
            },
          ]),
          stderr: '',
        });
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: '{"config":{"volatile.uuid":"restored-volume"}}',
        stderr: '',
      });
    },
  });
  expect((await driver.get('pod'))?.instanceId).toBe('restored-volume');
});

it('reads the scoped root volume for the exact name and selected remote', async () => {
  const calls: ExecRequest[] = [];
  const value = await readRootVolumeIdentity(
    (request) => {
      calls.push(request);
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: '{"config":{"volatile.uuid":"new-volume"}}',
        stderr: '',
      });
    },
    { expanded_devices: { root: { type: 'disk', path: '/', pool: 'pool-a' } } },
    'pod',
    'project-a',
    'remote-a',
  );
  expect(value).toBe('new-volume');
  expect(calls[0]?.args).toEqual([
    'query',
    'remote-a:/1.0/storage-pools/pool-a/volumes/container/pod?project=project-a',
  ]);
});

it('identifies the unique root disk and its volume identity', () => {
  expect(
    rootVolumePool({
      expanded_devices: {
        root: { type: 'disk', path: '/', pool: 'pool-a' },
        data: { type: 'disk', path: '/data', pool: 'other' },
      },
    }),
  ).toBe('pool-a');
  expect(volumeIdentity({ config: { 'volatile.uuid': 'volume-id' } })).toBe('volume-id');
});

it('rejects ambiguous root disks and malformed volume identities', () => {
  expect(() =>
    rootVolumePool({
      expanded_devices: {
        a: { type: 'disk', path: '/', pool: 'p' },
        b: { type: 'disk', path: '/', pool: 'q' },
      },
    }),
  ).toThrow();
  expect(() => volumeIdentity({ config: { 'volatile.uuid': 4 } })).toThrow();
  expect(volumeIdentity({ config: {} })).toBeUndefined();
});

it('does not treat a failed volume read as an absent identity', async () => {
  await expect(
    readRootVolumeIdentity(
      () => Promise.resolve({ exitCode: 1, signal: null, stdout: '', stderr: 'unavailable' }),
      { expanded_devices: { root: { type: 'disk', path: '/', pool: 'p' } } },
      'pod',
      'default',
    ),
  ).rejects.toThrow('unavailable');
});
