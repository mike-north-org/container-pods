/** Exercise template configuration evidence and explicit updates on the CI LXD channels. */
import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  convergeTemplate,
  createLocalExec,
  createLxdDriver,
  launchTemplate,
  parseTemplate,
} from '../../src/index.js';

it('verifies launch configuration, applies a live setting and runs only the explicit command', async () => {
  const name = `ctp-converge-${randomUUID()}`;
  const directory = await mkdtemp(join(tmpdir(), 'ctp-converge-'));
  const exec = createLocalExec();
  const driver = createLxdDriver({ exec, project: 'default', canStart: () => true });
  const bind = createServer();
  try {
    await chmod(directory, 0o755);
    await new Promise<void>((resolve, reject) => {
      bind.once('error', reject);
      bind.listen(0, '127.0.0.1', resolve);
    });
    const address = bind.address();
    if (!address || typeof address === 'string') throw new Error('Missing port reservation');
    await new Promise<void>((resolve, reject) => {
      bind.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
    const declaration = {
      image: process.env.CONTAINER_PODS_TEST_IMAGE ?? 'ubuntu:24.04',
      mounts: [{ type: 'bind', source: directory, target: '/mnt/shared', readonly: true }],
      forwardPorts: [address.port],
      containerEnv: { TEMPLATE_CONFIG: 'configured' },
    };
    const initial = parseTemplate(JSON.stringify(declaration));
    if (!initial.ok) throw new Error(initial.error);
    const launch = await launchTemplate(driver, initial.value, name);
    expect(launch.steps.at(-1)).toMatchObject({ kind: 'start', status: 'ok' });
    const instance = await driver.requireInstance(name);
    const fingerprint = instance.metadata['volatile.base_image'];
    if (!instance.instanceId || !fingerprint) throw new Error('Missing fixture identity');
    const account = await driver.exec(name, ['/usr/sbin/useradd', '-m', '-u', '1234', 'worker']);
    expect(account.exitCode, account.stderr).toBe(0);

    const desired = parseTemplate(
      JSON.stringify({
        ...declaration,
        remoteUser: 'worker',
        userEnvProbe: 'none',
        remoteEnv: { TEMPLATE_OVERRIDE: 'template' },
        postCreateCommand: 'touch /tmp/template-hook-ran',
        customizations: {
          'container-pods': { settings: { memoryMax: { action: 'set', value: 536870912 } } },
        },
      }),
    );
    if (!desired.ok) throw new Error(desired.error);
    const options: Parameters<typeof convergeTemplate>[3] = {
      expectedInstanceId: instance.instanceId,
      expectedImageFingerprint: fingerprint,
      steps: [
        {
          kind: 'run',
          as: 'template-user',
          cwd: '/tmp',
          output: 'buffered',
          argv: [
            '/bin/sh',
            '-c',
            'test ! -e /tmp/template-hook-ran && test -z "${USER+x}" && id -u && pwd && printf "%s|%s" "$TEMPLATE_CONFIG" "$TEMPLATE_OVERRIDE"',
          ],
          env: { TEMPLATE_OVERRIDE: 'step' },
        },
      ],
    };
    const drift = parseTemplate(
      JSON.stringify({ ...declaration, containerEnv: { TEMPLATE_CONFIG: 'drift' } }),
    );
    if (!drift.ok) throw new Error(drift.error);
    expect(await convergeTemplate(driver, drift.value, name, options)).toMatchObject({
      status: 'refused',
      blockers: [{ key: 'containerEnv', kind: 'requires-offline-change' }],
    });
    const updated = await convergeTemplate(driver, desired.value, name, options);
    expect(updated).toMatchObject({
      status: 'completed',
      configuredKeys: ['containerEnv', 'mounts', 'forwardPorts'],
      lifecycleOnly: ['postCreateCommand'],
      steps: [{ result: { stdout: '1234\n/tmp\nconfigured|step' } }],
    });
    if (updated.status === 'refused') throw new Error('Convergence refused');
    expect(['enforced', 'configured-only']).toContain(updated.applyResult?.memoryMax?.status);
    const memory = await exec({
      command: 'lxc',
      args: ['--project', 'default', 'config', 'get', name, 'limits.memory'],
    });
    expect(memory.exitCode, memory.stderr).toBe(0);
    expect(memory.stdout.trim()).toBe('536870912');
  } finally {
    try {
      if (bind.listening)
        await new Promise<void>((resolve) => {
          bind.close(() => {
            resolve();
          });
        });
      if (await driver.get(name)) await driver.forceRemove(name);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
});
