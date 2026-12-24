/** Live regressions for project targeting and client alias suppression. */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLocalExec, type Exec } from '../../src/exec.js';
import { createLxdDriver } from '../../src/lxd-driver.js';
import { CreationTracker, removeIfPresent } from '../support/cleanup.js';

const local = createLocalExec();
const id = randomBytes(4).toString('hex');
const project = `ctp-test-${id}`;
const name = `ctp-safety-${id}`;
const aliasName = `ctp-alias-${id}`;
const ephemeralName = `ctp-ephemeral-${id}`;
const legacyName = `ctp-legacy-${id}`;
const partialName = `ctp-partial-${id}`;
const image = process.env.CONTAINER_PODS_TEST_IMAGE ?? 'ubuntu-minimal:24.04';
const defaultDriver = createLxdDriver({ exec: local, project: 'default', canStart: () => true });
const selectedDriver = createLxdDriver({ exec: local, project, canStart: () => true });
let createdProject = false;
const installedAliases = new Set<string>();
const tracker = new CreationTracker();

async function lxc(args: string[], exec: Exec = local): Promise<void> {
  const result = await exec({ command: 'lxc', args });
  if (result.exitCode !== 0) throw new Error(`lxc failed: ${result.stderr}`);
}

describe('LXD targeting and aliases', () => {
  beforeAll(async () => {
    await tracker.track(() =>
      lxc([
        'project',
        'create',
        project,
        '-c',
        'features.profiles=true',
        '-c',
        'features.images=false',
      ]),
    );
    createdProject = true;
    await lxc([
      '--project',
      project,
      'profile',
      'device',
      'add',
      'default',
      'root',
      'disk',
      'path=/',
      'pool=default',
    ]);
  });

  afterAll(async () => {
    await tracker.settle();
    const errors: unknown[] = [];
    for (const [driver, instance] of [
      [defaultDriver, name],
      [selectedDriver, name],
      [defaultDriver, aliasName],
      [defaultDriver, ephemeralName],
      [defaultDriver, legacyName],
      [defaultDriver, partialName],
    ] as const) {
      try {
        await removeIfPresent(
          instance,
          async (item) => (await driver.get(item)) !== undefined,
          (item) => driver.forceRemove(item),
        );
      } catch (error) {
        errors.push(error);
      }
    }
    if (createdProject) {
      try {
        await lxc(['project', 'delete', project]);
      } catch (error) {
        errors.push(error);
      }
    }
    for (const alias of installedAliases) {
      try {
        await lxc(['alias', 'remove', alias]);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw new AggregateError(errors, 'LXD safety test cleanup failed');
  });

  it('unfreezes only the instance in the selected project', async () => {
    await tracker.track(() => defaultDriver.launch(image, name));
    await tracker.track(() => selectedDriver.launch(image, name));
    await defaultDriver.pause(name);
    await selectedDriver.pause(name);
    await selectedDriver.resume(name);
    expect((await defaultDriver.get(name))?.status).toBe('frozen');
    expect((await selectedDriver.get(name))?.status).toBe('running');
    await selectedDriver.forceRemove(name);
    await defaultDriver.forceRemove(name);
  });

  it('does not expand aliases that force stop or delete', async () => {
    await tracker.track(async () => {
      await lxc(['alias', 'add', 'stop', 'stop --force']);
      installedAliases.add('stop');
    });
    await tracker.track(async () => {
      await lxc(['alias', 'add', 'delete', 'delete --force']);
      installedAliases.add('delete');
    });
    await tracker.track(async () => {
      await lxc(['alias', 'add', 'query', 'list']);
      installedAliases.add('query');
    });
    const driver = defaultDriver;
    await tracker.track(() => driver.launch(image, aliasName));
    const url = `/1.0/instances/${aliasName}/state?project=default`;
    const unguarded = await local({ command: 'lxc', args: ['query', url] });
    const guarded = await local({ command: 'env', args: ['LXC_ALIASES=1', 'lxc', 'query', url] });
    expect(guarded.exitCode).toBe(0);
    expect(JSON.parse(guarded.stdout) as unknown).toMatchObject({ status: 'Running' });
    expect(unguarded.exitCode !== guarded.exitCode || unguarded.stdout !== guarded.stdout).toBe(
      true,
    );
    // A nonexistent remote, instance and archive keep the exact mutation
    // argument shapes harmless when the guarded command reaches LXD.
    await tracker.track(async () => {
      await lxc(['alias', 'add', 'default', '/usr/bin/printf alias-expanded']);
      installedAliases.add('default');
    });
    const missing = `ctp-missing-${id}`;
    const absentArchive = `/nonexistent-container-pods-${id}/archive`;
    for (const subcommand of [
      ['launch', '--', 'missing-remote:image', missing],
      ['init', '--', 'missing-remote:image', missing],
      ['start', '--', missing],
      ['restart', '--', missing],
      ['pause', '--', missing],
      ['exec', '--', missing, 'true'],
      ['config', 'set', '--', missing, 'user.example.label=value'],
      [
        'config',
        'device',
        'add',
        '--',
        missing,
        'tun',
        'unix-char',
        'source=/dev/net/tun',
        'path=/dev/net/tun',
      ],
      ['config', 'device', 'set', '--', missing, 'eth0', 'ipv4.address=203.0.113.7'],
      ['config', 'device', 'override', '--', missing, 'eth0', 'ipv4.address=203.0.113.7'],
      ['import', '--storage', 'default', '--', absentArchive, missing],
      ['export', '--instance-only', '--', missing, absentArchive],
    ]) {
      const args = ['--project', 'default', ...subcommand];
      const exposed = await local({ command: 'lxc', args });
      const protectedResult = await local({
        command: 'env',
        args: ['LXC_ALIASES=1', 'lxc', ...args],
      });
      expect(exposed.exitCode).not.toBe(0);
      expect(exposed.stderr).toMatch(/processing aliases failed/i);
      expect(protectedResult.exitCode).not.toBe(0);
      expect(protectedResult.stderr).not.toMatch(/processing aliases failed/i);
    }
    const unit = await driver.exec(aliasName, [
      'systemd-run',
      '--unit',
      'ctp-slow',
      '-p',
      'TimeoutStopSec=300',
      'sh',
      '-c',
      'trap "" TERM; touch /run/ctp-slow-ready; while :; do sleep 1; done',
    ]);
    expect(unit.exitCode).toBe(0);
    const deadline = Date.now() + 30_000;
    let ready: boolean;
    do {
      ready = (await driver.exec(aliasName, ['test', '-f', '/run/ctp-slow-ready'])).exitCode === 0;
      if (ready) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    } while (Date.now() < deadline);
    expect(ready, 'slow-stop service did not install its trap').toBe(true);
    const stopArgs = [
      'query',
      url,
      '--request',
      'PUT',
      '--data',
      '{"action":"stop","timeout":5,"force":false}',
      '--wait',
    ];
    const unguardedStop = await local({ command: 'lxc', args: stopArgs });
    expect(unguardedStop.exitCode).not.toBe(0);
    expect(unguardedStop.stderr).toMatch(/unknown flag.*request/i);
    const stopError: unknown = await driver
      .stop(aliasName, { timeoutSeconds: 5 })
      .catch((error: unknown) => error);
    expect(['LXD operation failed', 'LXD operation wait failed']).toContain(
      (stopError as Error).message,
    );
    expect((stopError as { providerDiagnostic: string }).providerDiagnostic).toMatch(
      /timed?\s*out|timeout|deadline exceeded/i,
    );
    expect((await driver.get(aliasName))?.status).toBe('running');
    const deleteUrl = `/1.0/instances/${aliasName}?project=default`;
    const unguardedDelete = await local({
      command: 'lxc',
      args: ['query', deleteUrl, '--request', 'DELETE', '--wait'],
    });
    expect(unguardedDelete.exitCode).not.toBe(0);
    expect(unguardedDelete.stderr).toMatch(/unknown flag.*request/i);
    await expect(driver.remove(aliasName)).rejects.toMatchObject({
      outcome: 'failed',
      providerDiagnostic: expect.stringMatching(/instance is running/i) as string,
    });
    expect((await driver.get(aliasName))?.status).toBe('running');
    await driver.forceStop(aliasName);
    expect((await driver.get(aliasName))?.status).toBe('stopped');
    await driver.forceRemove(aliasName);
  });

  it('force-removes a running ephemeral instance', async () => {
    const result = await tracker.track(() =>
      local({
        command: 'env',
        args: [
          'LXC_ALIASES=1',
          'lxc',
          '--project',
          'default',
          'launch',
          '--ephemeral',
          '--',
          image,
          ephemeralName,
        ],
      }),
    );
    expect(result.exitCode, result.stderr).toBe(0);
    await defaultDriver.forceRemove(ephemeralName);
    expect(await defaultDriver.get(ephemeralName)).toBeUndefined();
  });

  it('manages an existing daemon-created instance', async () => {
    await tracker.track(() => lxc(['init', '--', image, legacyName]));
    expect((await defaultDriver.get(legacyName))?.status).toBe('stopped');
    await defaultDriver.start(legacyName);
    expect(
      (await defaultDriver.exec(legacyName, ['true'], { forceNoninteractive: false })).exitCode,
    ).toBe(0);
    await defaultDriver.stop(legacyName, { timeoutSeconds: 60 });
    await defaultDriver.remove(legacyName);
  });

  it('reports a stopped instance when a later delete is refused', async () => {
    await tracker.track(() => defaultDriver.launch(image, partialName));
    const refused = new Error('delete refused');
    const driver = createLxdDriver({
      project: 'default',
      canStart: () => true,
      exec: (request) =>
        request.args?.includes('DELETE') ? Promise.reject(refused) : local(request),
    });
    await expect(driver.forceRemove(partialName)).rejects.toMatchObject({
      name: 'LxdForceRemovePartialError',
      cause: refused,
    });
    expect((await defaultDriver.get(partialName))?.status).toBe('stopped');
  });
});
