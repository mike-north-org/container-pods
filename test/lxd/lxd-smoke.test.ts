/**
 * Smoke test against a real LXD daemon. It checks that the CI harness can
 * launch, exec into, stop and remove a container through `Exec`, so later
 * driver and conformance suites have a known-good base.
 *
 * Run with `npm run test:lxd` on a machine where `lxc` can reach LXD.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLocalExec, createLxdDriver, type Exec, type ExecResult } from '../../src/index.js';
import { hasPendingOperation } from '../../src/lxd/operations.js';
import {
  assertSampleProjection,
  backupDeleteReference,
  selectOperationReference,
} from '../support/lxd-smoke-evidence.js';

const exec = createLocalExec();
// A small image from the default remotes that ship with LXD.
const image = process.env.CONTAINER_PODS_TEST_IMAGE ?? 'ubuntu-minimal:24.04';
const name = `ctp-test-${randomBytes(4).toString('hex')}`;
const driver = createLxdDriver({ exec, project: 'default', canStart: () => true });

async function lxc(args: string[], stdin?: string): Promise<ExecResult> {
  return exec({ command: 'lxc', args, stdin });
}

/** Run `lxc` and fail with its output when it exits non-zero. */
async function lxcOk(args: string[], stdin?: string): Promise<ExecResult> {
  const result = await lxc(args, stdin);
  if (result.exitCode !== 0) {
    throw new Error(
      `lxc ${args.join(' ')} exited ${String(result.exitCode)}\n${result.stdout}${result.stderr}`,
    );
  }
  return result;
}

interface InstanceState {
  name: string;
  status: string;
}

async function instance(): Promise<InstanceState | undefined> {
  const result = await lxcOk(['list', '--format', 'json', name]);
  const all = JSON.parse(result.stdout) as InstanceState[];
  return all.find((entry) => entry.name === name);
}

describe('LXD smoke', () => {
  beforeAll(async () => {
    await lxcOk(['launch', image, name]);
  });

  afterAll(async () => {
    // Best effort: leave no container behind even when a test failed.
    await lxc(['delete', '--force', name]);
  });

  it('reports the container as running', async () => {
    expect(await instance()).toMatchObject({ name, status: 'Running' });
    let state: string | undefined;
    const capturingExec: Exec = async (request) => {
      const result = await exec(request);
      state = result.stdout;
      return result;
    };
    const sample = await createLxdDriver({
      exec: capturingExec,
      project: 'default',
      canStart: () => true,
    }).samples(name);
    if (state === undefined) throw new Error('No state response captured');
    assertSampleProjection(
      JSON.parse(state) as { cpu?: { usage?: number }; memory?: { usage?: number } },
      sample,
    );
  });

  it('observes exact identity and guest interface state', async () => {
    const driver = createLxdDriver({ exec, project: 'default', canStart: () => true });
    const observed = await driver.requireInstance(name);
    expect(observed.name).toBe(name);
    expect(observed.ipv4ByInterface).toBeDefined();
    expect(observed.ipv4ByInterface?.['lo']).toContainEqual({
      address: '127.0.0.1',
      scope: 'local',
    });
    expect(await driver.get(name.slice(0, -1))).toBeUndefined();
  });

  it('runs a command inside with env and stdin', async () => {
    const result = await lxcOk(
      [
        'exec',
        name,
        '--env',
        'GREETING=hello',
        '--',
        'sh',
        '-c',
        'read line; echo "$GREETING $line"',
      ],
      'from stdin\n',
    );
    expect(result.stdout.trim()).toBe('hello from stdin');
  });

  it('reports a non-zero exit status from inside', async () => {
    const result = await lxc(['exec', name, '--', 'sh', '-c', 'exit 7']);
    expect(result.exitCode).toBe(7);
  });

  it('interprets operation references returned for instance, snapshot and backup actions', async () => {
    const root = `/1.0/instances/${name}`;
    async function operation(
      method: string,
      path: string,
      reference: string,
      data?: string,
    ): Promise<void> {
      const args = ['query', '--raw', '--request', method, path];
      if (data !== undefined) args.push('--data', data);
      const response = JSON.parse((await lxcOk(args)).stdout) as {
        operation: string;
        metadata: { resources?: Record<string, string[]>; metadata?: Record<string, unknown> };
      };
      expect(response.operation).toMatch(/^\/1\.0\/operations\//);
      const operation = response.metadata;
      const selected = selectOperationReference(operation, reference);
      expect(hasPendingOperation(JSON.stringify([selected]), name, 'default')).toEqual({
        pending: true,
        skipped: 0,
      });
      const final = JSON.parse((await lxcOk(['query', `${response.operation}/wait`])).stdout) as {
        status_code: number;
        err?: string;
      };
      expect(final.status_code, `Operation failed: ${final.err ?? ''}`).toBe(200);
    }
    await operation('PUT', `${root}/state`, root, JSON.stringify({ action: 'freeze' }));
    await operation('PUT', `${root}/state`, root, JSON.stringify({ action: 'unfreeze' }));
    await operation(
      'POST',
      `${root}/snapshots`,
      `${root}/snapshots/sample`,
      JSON.stringify({ name: 'sample' }),
    );
    await operation('DELETE', `${root}/snapshots/sample`, `${root}/snapshots/sample`);
    await operation(
      'POST',
      `${root}/backups`,
      `${root}/backups/sample`,
      JSON.stringify({ name: 'sample', instance_only: true }),
    );
    const server = JSON.parse((await lxcOk(['query', '/1.0'])).stdout) as {
      environment: { server_version: string };
    };
    await operation(
      'DELETE',
      `${root}/backups/sample`,
      backupDeleteReference(server.environment.server_version, root, `${root}/backups/sample`),
    );
  });

  it('stops and removes the container', async () => {
    await lxcOk(['stop', name, '--timeout', '60']);
    expect(await instance()).toMatchObject({ status: 'Stopped' });
    const sample = await driver.samples(name);
    expect(sample.cpuNanoseconds).toBeUndefined();
    expect(sample.memoryBytes).toBeUndefined();
    expect(sample.swapBytes).toBeUndefined();
    await lxcOk(['delete', name]);
    expect(await instance()).toBeUndefined();
  });
});
