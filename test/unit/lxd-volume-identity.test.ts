import { expect, it } from 'vitest';
import {
  readRootVolumeIdentity,
  rootVolumePool,
  volumeIdentity,
} from '../../src/lxd/volume-identity.js';
import type { ExecRequest } from '../../src/exec.js';
import { createLxdDriver as createDriver, type LxdDriverOptions } from '../../src/lxd-driver.js';

it.each(['absent', 'replacement'] as const)('resolves a missing pool as %s', async (outcome) => {
  const row = {
    name: 'pod',
    type: 'container',
    status: 'Stopped',
    config: {},
    expanded_devices: { root: { type: 'disk', path: '/', pool: 'p' } },
  };
  let reads = 0;
  const calls: ExecRequest[] = [];
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: (request) => {
      calls.push(request);
      if (request.args?.includes('list'))
        return Promise.resolve({
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify(
            ++reads === 1
              ? [row]
              : outcome === 'replacement'
                ? [{ ...row, expanded_devices: { root: { type: 'disk', path: '/', pool: 'q' } } }]
                : [],
          ),
          stderr: '',
        });
      return Promise.resolve({
        exitCode: 1,
        signal: null,
        stdout: '',
        stderr: 'Error: Storage pool not found\n',
      });
    },
  });
  await expect(driver.remove('pod', { expectedInstanceId: 'old' })).rejects.toMatchObject({
    name: outcome === 'absent' ? 'LxdInstanceNotFoundError' : 'PodReplacedError',
  });
  expect(reads).toBe(2);
  expect(
    calls
      .filter((call) => call.args?.includes('list'))
      .every((call) => call.args?.includes('local:')),
  ).toBe(true);
  expect(calls.some((call) => call.args?.includes('DELETE'))).toBe(false);
});

it('reports a replacement of another instance type after the volume disappears', async () => {
  let reads = 0;
  const row = {
    name: 'pod',
    type: 'container',
    status: 'Stopped',
    config: {},
    expanded_devices: { root: { type: 'disk', path: '/', pool: 'p' } },
  };
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: (request) => {
      if (request.args?.includes('list'))
        return Promise.resolve({
          exitCode: 0,
          signal: null,
          stderr: '',
          stdout: JSON.stringify([
            { ...row, type: ++reads === 1 ? 'container' : 'virtual-machine' },
          ]),
        });
      return Promise.resolve({
        exitCode: 1,
        signal: null,
        stderr: 'Error: not found\n',
        stdout: '',
      });
    },
  });
  await expect(driver.remove('pod', { expectedInstanceId: 'old' })).rejects.toMatchObject({
    name: 'PodReplacedError',
    expectedInstanceId: 'old',
    actualInstanceId: undefined,
  });
});

/** Model a stable default remote for tests focused on volume outcomes. */
function createLxdDriver(options: LxdDriverOptions) {
  return createDriver({
    ...options,
    exec: (request) =>
      request.args?.[2] === 'remote'
        ? Promise.resolve({ exitCode: 0, signal: null, stderr: '', stdout: 'local\n' })
        : options.exec(request),
  });
}

it('pins the selected remote throughout the bracketed observation', async () => {
  const requests: ExecRequest[] = [];
  const row = {
    name: 'pod',
    type: 'container',
    status: 'Stopped',
    config: {},
    expanded_devices: { root: { type: 'disk', path: '/', pool: 'p' } },
  };
  const driver = createDriver({
    project: 'default',
    canStart: () => true,
    exec: (request) => {
      requests.push(request);
      if (request.args?.[2] === 'remote')
        return Promise.resolve({ exitCode: 0, signal: null, stderr: '', stdout: 'selected\n' });
      if (request.args?.includes('list'))
        return Promise.resolve({
          exitCode: 0,
          signal: null,
          stderr: '',
          stdout: JSON.stringify([row]),
        });
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stderr: '',
        stdout: '{"config":{"volatile.uuid":"id"}}',
      });
    },
  });
  expect((await driver.get('pod'))?.instanceId).toBe('id');
  const lists = requests.filter((r) => r.args?.includes('list'));
  const volumes = requests.filter((r) => r.args?.[2] === 'query');
  expect(lists).toHaveLength(2);
  expect(lists.every((r) => r.args?.includes('selected:'))).toBe(true);
  expect(volumes).toHaveLength(2);
  expect(volumes.every((r) => r.args?.[3]?.startsWith('selected:'))).toBe(true);
});

it('refuses a conditional call if the volume disappears after the middle instance read', async () => {
  const row = {
    name: 'pod',
    type: 'container',
    status: 'Stopped',
    config: {},
    expanded_devices: { root: { type: 'disk', path: '/', pool: 'p' } },
  };
  let volumes = 0;
  let lists = 0;
  let writes = 0;
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: (request) => {
      if (request.args?.includes('list'))
        return Promise.resolve({
          exitCode: 0,
          signal: null,
          stderr: '',
          stdout: JSON.stringify(++lists > 2 ? [] : [row]),
        });
      if (request.args?.includes('DELETE')) writes++;
      if (++volumes === 1)
        return Promise.resolve({
          exitCode: 0,
          signal: null,
          stderr: '',
          stdout: '{"config":{"volatile.uuid":"id"}}',
        });
      return Promise.resolve({
        exitCode: 1,
        signal: null,
        stderr: 'Error: not found\n',
        stdout: '',
      });
    },
  });
  await expect(driver.remove('pod', { expectedInstanceId: 'id' })).rejects.toMatchObject({
    name: 'LxdInstanceNotFoundError',
  });
  expect(writes).toBe(0);
});

it.each(['absent', 'replacement'] as const)(
  'resolves a disappearing volume as %s on a conditional call',
  async (outcome) => {
    const row = {
      name: 'pod',
      type: 'container',
      status: 'Stopped',
      config: {},
      expanded_devices: { root: { type: 'disk', path: '/', pool: 'p' } },
    };
    let lists = 0;
    let writes = 0;
    const driver = createLxdDriver({
      project: 'default',
      canStart: () => true,
      exec: (request) => {
        if (request.args?.includes('list'))
          return Promise.resolve({
            exitCode: 0,
            signal: null,
            stderr: '',
            stdout: JSON.stringify(++lists > 1 && outcome === 'absent' ? [] : [row]),
          });
        if (request.args?.includes('DELETE')) writes++;
        return Promise.resolve({
          exitCode: 1,
          signal: null,
          stdout: '',
          stderr: 'Error: Storage volume not found\n',
        });
      },
    });
    await expect(driver.remove('pod', { expectedInstanceId: 'old' })).rejects.toMatchObject({
      name: outcome === 'absent' ? 'LxdInstanceNotFoundError' : 'PodReplacedError',
    });
    expect(writes).toBe(0);
  },
);

it('never attaches a replacement volume identity to the previous instance row', async () => {
  const a = {
    name: 'pod',
    type: 'container',
    status: 'Stopped',
    config: { 'user.owner': 'A' },
    expanded_devices: { root: { type: 'disk', path: '/', pool: 'p' } },
  };
  const b = { ...a, config: { 'user.owner': 'B' } };
  let reads = 0;
  let volumes = 0;
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: (request) => {
      if (request.args?.includes('list'))
        return Promise.resolve({
          exitCode: 0,
          signal: null,
          stderr: '',
          stdout: JSON.stringify([reads++ === 0 ? a : b]),
        });
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stderr: '',
        stdout: JSON.stringify({ config: { 'volatile.uuid': volumes++ === 0 ? 'id-a' : 'id-b' } }),
      });
    },
  });
  const result = await driver.get('pod');
  expect(result?.metadata['user.owner']).not.toBe('A');
  expect(result?.instanceId).toBeUndefined();
});

it('returns the replacement row when replacement precedes both volume reads', async () => {
  const a = {
    name: 'pod',
    type: 'container',
    status: 'Stopped',
    config: { 'user.owner': 'A' },
    expanded_devices: { root: { type: 'disk', path: '/', pool: 'p' } },
  };
  const b = { ...a, config: { 'user.owner': 'B' } };
  let reads = 0;
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: (request) =>
      Promise.resolve({
        exitCode: 0,
        signal: null,
        stderr: '',
        stdout: request.args?.includes('list')
          ? JSON.stringify([reads++ === 0 ? a : b])
          : '{"config":{"volatile.uuid":"id-b"}}',
      }),
  });
  expect(await driver.get('pod')).toMatchObject({
    metadata: { 'user.owner': 'B' },
    instanceId: 'id-b',
  });
});

it('allows instance observation when root volume access is denied', async () => {
  const row = {
    name: 'pod',
    type: 'container',
    status: 'Stopped',
    config: {},
    expanded_devices: { root: { type: 'disk', path: '/', pool: 'p' } },
  };
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: (request) => {
      if (request.args?.includes('list'))
        return Promise.resolve({
          exitCode: 0,
          signal: null,
          stderr: '',
          stdout: JSON.stringify([row]),
        });
      return Promise.resolve({
        exitCode: 1,
        signal: null,
        stderr: 'Error: not authorized\n',
        stdout: '',
      });
    },
  });
  expect(await driver.get('pod')).toMatchObject({ name: 'pod', status: 'stopped' });
  expect((await driver.get('pod'))?.instanceId).toBeUndefined();
  expect(await driver.list()).toMatchObject([{ name: 'pod', status: 'stopped' }]);
});

it('allows a name-only start without storage-volume access and refuses conditional removal', async () => {
  const row = {
    name: 'pod',
    type: 'container',
    status: 'Stopped',
    config: {},
    expanded_devices: { root: { type: 'disk', path: '/', pool: 'p' } },
  };
  let writes = 0;
  let volumeReads = 0;
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: (request) => {
      if (request.args?.includes('list'))
        return Promise.resolve({
          exitCode: 0,
          signal: null,
          stderr: '',
          stdout: JSON.stringify([row]),
        });
      if (request.args?.includes('PUT')) {
        writes++;
        return Promise.resolve({ exitCode: 0, signal: null, stderr: '', stdout: '' });
      }
      volumeReads++;
      return Promise.resolve({
        exitCode: 1,
        signal: null,
        stderr: 'Error: not authorized\n',
        stdout: '',
      });
    },
  });
  await expect(driver.start('pod')).resolves.toBeUndefined();
  expect(volumeReads).toBe(0);
  await expect(driver.remove('pod', { expectedInstanceId: 'id' })).rejects.toMatchObject({
    name: 'PodReplacedError',
    actualInstanceId: undefined,
  });
  expect(writes).toBe(1);
});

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
