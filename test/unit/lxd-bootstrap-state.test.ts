/** State projection retains both requested values and every pristine collection. */
import { expect, it } from 'vitest';
import type { Exec } from '../../src/exec.js';
import { readBootstrapState } from '../../src/lxd/bootstrap-state.js';

it('collects root configuration and scoped inventory without losing extra resources', async () => {
  const exec: Exec = (request) => {
    const url = request.args?.at(-1) ?? '';
    let metadata: unknown = [];
    if (url.endsWith('/1.0'))
      metadata = {
        auth: 'trusted',
        config: {},
        environment: {
          server_version: '5.21.0',
          server_clustered: false,
          certificate_fingerprint: 'fixture',
          server_pid: 42,
        },
      };
    if (url.includes('/projects?')) metadata = [{ name: 'default', config: {} }];
    if (url.includes('/profiles?')) metadata = [{ name: 'default', config: {}, devices: {} }];
    if (url.includes('/network-acls?')) metadata = [{ name: 'extra' }];
    if (url.includes('/networks?'))
      metadata = [
        { name: 'nic0', managed: false, type: 'physical', status: '', config: {} },
        { name: 'bridge0', managed: true, type: 'bridge', status: 'Created', config: {} },
      ];
    if (url.includes('/auth/groups?')) metadata = [{ name: 'unexpected' }];
    if (url.includes('/operations?')) metadata = {};
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify({ type: 'sync', status_code: 200, metadata }),
      stderr: '',
    });
  };
  const state = await readBootstrapState(exec);
  expect(state.requested.profiles).toMatchObject([{ name: 'default' }]);
  expect(state.requested.networks).toMatchObject([{ name: 'nic0' }, { name: 'bridge0' }]);
  expect(state.pristine).toMatchObject({
    version: '5.21.0',
    networkAcls: [{ name: 'extra' }],
    authGroups: [{ name: 'unexpected' }],
    operations: {},
    networks: [{ name: 'bridge0', managed: true }],
  });
});

it('rejects a network whose management status is unknown', async () => {
  const exec: Exec = (request) => {
    const url = request.args?.at(-1) ?? '';
    let metadata: unknown = [];
    if (url.endsWith('/1.0'))
      metadata = {
        auth: 'trusted',
        config: {},
        environment: {
          server_version: '5.21.0',
          server_clustered: false,
          certificate_fingerprint: 'fixture',
          server_pid: 42,
        },
      };
    if (url.includes('/projects?')) metadata = [{ name: 'default', config: {} }];
    if (url.includes('/networks?')) metadata = [{ name: 'nic0' }];
    if (url.includes('/operations?')) metadata = {};
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify({ type: 'sync', status_code: 200, metadata }),
      stderr: '',
    });
  };
  await expect(readBootstrapState(exec)).rejects.toThrow();
});

it('rejects inventory if the serving daemon changes while it is collected', async () => {
  let roots = 0;
  const exec: Exec = (request) => {
    const url = request.args?.at(-1) ?? '';
    let metadata: unknown = [];
    if (url.endsWith('/1.0'))
      metadata = {
        auth: 'trusted',
        config: {},
        environment: {
          server_version: '5.21.0',
          server_clustered: false,
          certificate_fingerprint: 'fixture',
          server_pid: ++roots === 1 ? 42 : 43,
        },
      };
    if (url.includes('/projects?')) metadata = [{ name: 'default', config: {} }];
    if (url.includes('/operations?')) metadata = {};
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify({ type: 'sync', status_code: 200, metadata }),
      stderr: '',
    });
  };
  await expect(readBootstrapState(exec)).rejects.toThrow();
  expect(roots).toBe(2);
});

it('does not treat an untrusted root response as complete state', async () => {
  let calls = 0;
  const exec: Exec = () => {
    calls++;
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify({
        type: 'sync',
        status_code: 200,
        metadata: {
          auth: 'untrusted',
          config: {},
          environment: { server_version: '5.21.0', server_clustered: false },
        },
      }),
      stderr: '',
    });
  };
  await expect(readBootstrapState(exec)).rejects.toThrow();
  expect(calls).toBe(1);
});

it('fails if the server configuration is incomplete', async () => {
  const exec: Exec = () =>
    Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: '{"type":"sync","status_code":200,"metadata":{}}',
      stderr: '',
    });
  await expect(readBootstrapState(exec)).rejects.toThrow();
});
