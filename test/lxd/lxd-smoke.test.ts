/**
 * Smoke test against a real LXD daemon. It checks that the CI harness can
 * launch, exec into, stop and remove a container through `Exec`, so later
 * driver and conformance suites have a known-good base.
 *
 * Run with `npm run test:lxd` on a machine where `lxc` can reach LXD.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLocalExec, createLxdDriver, type ExecResult } from '../../src/index.js';
import { hasPendingOperation } from '../../src/lxd/operations.js';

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
    const sample = await driver.samples(name);
    expect(sample.cpuNanoseconds).toEqual(expect.any(Number));
    expect(sample.memoryBytes).toEqual(expect.any(Number));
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
    async function operation(method: string, path: string, data?: string): Promise<void> {
      const args = ['query', '--raw', '--request', method, path];
      if (data !== undefined) args.push('--data', data);
      const response = JSON.parse((await lxcOk(args)).stdout) as {
        operation: string;
        metadata: { resources?: unknown; metadata?: unknown };
      };
      expect(response.operation).toMatch(/^\/1\.0\/operations\//);
      const operation = response.metadata;
      expect(
        hasPendingOperation(JSON.stringify([{ ...operation, status_code: 103 }]), name, 'default'),
      ).toBe(true);
      await lxcOk(['query', `${response.operation}/wait`]);
    }
    await operation('PUT', `${root}/state`, JSON.stringify({ action: 'freeze' }));
    await operation('PUT', `${root}/state`, JSON.stringify({ action: 'unfreeze' }));
    await operation('POST', `${root}/snapshots`, JSON.stringify({ name: 'sample' }));
    await operation('DELETE', `${root}/snapshots/sample`);
    await operation(
      'POST',
      `${root}/backups`,
      JSON.stringify({ name: 'sample', instance_only: true }),
    );
    await operation('DELETE', `${root}/backups/sample`);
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
