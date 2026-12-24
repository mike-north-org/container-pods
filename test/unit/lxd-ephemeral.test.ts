import { expect, it } from 'vitest';
import { createLxdDriver } from '../../src/lxd-driver.js';
import { FakeLxd } from '../support/fake-lxd.js';
import type { Exec } from '../../src/exec.js';
import { lxdHttpFixture } from '../support/lxd-http-fixture.js';

it('does not treat a replacement of another type as absence after stopping', async () => {
  const calls: string[] = [];
  let stopped = false;
  const exec: Exec = (request) => {
    if (request.args?.[2] === 'remote')
      return Promise.resolve({ exitCode: 0, signal: null, stdout: 'local\n', stderr: '' });
    if (request.args?.includes('DELETE')) calls.push('delete');
    else if (request.args?.includes('list')) calls.push('lookup');
    else if (request.args?.includes('PUT')) {
      calls.push('stop');
      stopped = true;
    } else calls.push('read');
    const stdout = request.args?.includes('list')
      ? JSON.stringify(
          stopped
            ? [{ name: 'ctr-1', type: 'virtual-machine', status: 'Stopped', config: {} }]
            : [],
        )
      : request.args?.includes('PUT')
        ? '{"type":"sync"}'
        : '{"status":"Running","ephemeral":true}';
    return Promise.resolve({ exitCode: 0, signal: null, stdout, stderr: '' });
  };
  const driver = createLxdDriver({
    exec: lxdHttpFixture(exec, 'default'),
    project: 'default',
    canStart: () => true,
  });
  const error: unknown = await driver.forceRemove('ctr-1').catch((caught: unknown) => caught);
  expect(error).toMatchObject({
    outcome: 'indeterminate',
    cause: expect.objectContaining({ name: 'LxdWrongInstanceTypeError' }) as unknown,
  });
  expect(calls).toEqual(['read', 'stop', 'lookup']);
});

it('treats an ephemeral instance disappearing on forced stop as removed', async () => {
  const host = new FakeLxd();
  let deletes = 0;
  const exec: Exec = (request) => {
    if (request.args?.includes('DELETE')) deletes += 1;
    return host.exec(request);
  };
  const driver = createLxdDriver({
    exec: lxdHttpFixture(exec, 'default'),
    project: 'default',
    canStart: () => true,
  });
  await driver.launch('image-a', 'ctr-1');
  host.markEphemeral('ctr-1');
  await expect(driver.forceRemove('ctr-1')).resolves.toBeUndefined();
  expect(deletes).toBe(0);
  expect(await driver.get('ctr-1')).toBeUndefined();
});

it('propagates storage not-found when an ephemeral instance remains after stop', async () => {
  const host = new FakeLxd();
  const exec: Exec = (request) => {
    if (request.args?.includes('DELETE'))
      return Promise.resolve({
        exitCode: 1,
        signal: null,
        stdout: '',
        stderr: 'Storage volume not found',
      });
    return host.exec(request);
  };
  const driver = createLxdDriver({
    exec: lxdHttpFixture(exec, 'default'),
    project: 'default',
    canStart: () => true,
  });
  await driver.launch('image-a', 'ctr-1');
  host.markEphemeral('ctr-1');
  host.deferEphemeralRemoval('ctr-1');
  await expect(driver.forceRemove('ctr-1')).rejects.toMatchObject({
    cause: { providerDiagnostic: 'Storage volume not found' },
  });
  expect((await driver.get('ctr-1'))?.status).toBe('stopped');
});

it('fails closed when absence cannot be confirmed after an ephemeral stop', async () => {
  const host = new FakeLxd();
  let deletes = 0;
  const exec: Exec = (request) => {
    if (request.args?.includes('DELETE')) deletes += 1;
    if (request.args?.includes('list'))
      return Promise.resolve({
        exitCode: 1,
        signal: null,
        stdout: '',
        stderr: 'inventory unavailable',
      });
    return host.exec(request);
  };
  const driver = createLxdDriver({
    exec: lxdHttpFixture(exec, 'default'),
    project: 'default',
    canStart: () => true,
  });
  await driver.launch('image-a', 'ctr-1');
  host.markEphemeral('ctr-1');
  await expect(driver.forceRemove('ctr-1')).rejects.toMatchObject({
    cause: { providerDiagnostic: 'inventory unavailable' },
  });
  expect(deletes).toBe(0);
});

it('does not suppress not-found when no forced stop succeeded', async () => {
  const exec: Exec = (request) =>
    Promise.resolve(
      request.args?.includes('DELETE')
        ? { exitCode: 1, signal: null, stdout: '', stderr: 'not found' }
        : {
            exitCode: 0,
            signal: null,
            stdout: '{"status":"Stopped","ephemeral":false}',
            stderr: '',
          },
    );
  const driver = createLxdDriver({
    exec: lxdHttpFixture(exec, 'default'),
    project: 'default',
    canStart: () => true,
  });
  await expect(driver.forceRemove('ctr-1')).rejects.toMatchObject({
    providerDiagnostic: 'not found',
  });
});

it('rejects not-found on DELETE after stopping a persistent instance', async () => {
  const exec: Exec = (request) =>
    Promise.resolve(
      request.args?.includes('DELETE')
        ? { exitCode: 1, signal: null, stdout: '', stderr: 'not found' }
        : {
            exitCode: 0,
            signal: null,
            stdout: request.args?.includes('PUT')
              ? '{"type":"sync"}'
              : '{"status":"Running","ephemeral":false}',
            stderr: '',
          },
    );
  const driver = createLxdDriver({
    exec: lxdHttpFixture(exec, 'default'),
    project: 'default',
    canStart: () => true,
  });
  await expect(driver.forceRemove('ctr-1')).rejects.toMatchObject({
    outcome: 'indeterminate',
    cause: { providerDiagnostic: 'not found' },
  });
});

it('rejects an observation with no ephemeral flag before stopping', async () => {
  let changes = 0;
  const exec: Exec = (request) => {
    if (request.args?.includes('PUT') || request.args?.includes('DELETE')) changes += 1;
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: '{"status":"Running"}',
      stderr: '',
    });
  };
  const driver = createLxdDriver({
    exec: lxdHttpFixture(exec, 'default'),
    project: 'default',
    canStart: () => true,
  });
  await expect(driver.forceRemove('ctr-1')).rejects.toMatchObject({
    outcome: 'not-applied',
    cause: { message: expect.stringMatching(/invalid/i) as string },
  });
  expect(changes).toBe(0);
});

it('does not transfer ephemeral behavior to an instance with a reused name', async () => {
  const host = new FakeLxd();
  const driver = createLxdDriver({ exec: host.exec, project: 'default', canStart: () => true });
  await driver.launch('image-a', 'ctr-1');
  host.markEphemeral('ctr-1');
  await driver.forceRemove('ctr-1');
  await driver.launch('image-a', 'ctr-1');
  await driver.forceStop('ctr-1');
  expect((await driver.get('ctr-1'))?.status).toBe('stopped');
});

it('does not suppress unrelated deletion failures after a forced stop', async () => {
  const exec: Exec = (request) =>
    Promise.resolve(
      request.args?.includes('DELETE')
        ? { exitCode: 1, signal: null, stdout: '', stderr: 'permission denied' }
        : {
            exitCode: 0,
            signal: null,
            stdout: request.args?.includes('PUT')
              ? '{"type":"sync"}'
              : '{"status":"Running","ephemeral":false}',
            stderr: '',
          },
    );
  const driver = createLxdDriver({
    exec: lxdHttpFixture(exec, 'default'),
    project: 'default',
    canStart: () => true,
  });
  await expect(driver.forceRemove('ctr-1')).rejects.toMatchObject({
    cause: { providerDiagnostic: 'permission denied' },
  });
});

it('does not continue to deletion after a failed forced stop', async () => {
  let deleted = false;
  const exec: Exec = (request) => {
    if (request.args?.includes('DELETE')) deleted = true;
    return Promise.resolve(
      request.args?.includes('PUT')
        ? { exitCode: 1, signal: null, stdout: '', stderr: 'stop failed' }
        : {
            exitCode: 0,
            signal: null,
            stdout: '{"status":"Running","ephemeral":false}',
            stderr: '',
          },
    );
  };
  const driver = createLxdDriver({
    exec: lxdHttpFixture(exec, 'default'),
    project: 'default',
    canStart: () => true,
  });
  await expect(driver.forceRemove('ctr-1')).rejects.toMatchObject({
    providerDiagnostic: 'stop failed',
  });
  expect(deleted).toBe(false);
});
