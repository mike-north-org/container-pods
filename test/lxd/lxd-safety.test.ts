/** Live regressions for project targeting and client alias suppression. */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLocalExec, type Exec } from '../../src/exec.js';
import { createLxdDriver } from '../../src/lxd-driver.js';
import { CreationTracker } from '../support/cleanup.js';

const local = createLocalExec();
const id = randomBytes(4).toString('hex');
const project = `ctp-test-${id}`;
const name = `ctp-safety-${id}`;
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
        'features.profiles=false',
        '-c',
        'features.images=false',
      ]),
    );
    createdProject = true;
  });

  afterAll(async () => {
    await tracker.settle();
    const errors: unknown[] = [];
    for (const driver of [defaultDriver, selectedDriver]) {
      try {
        if (await driver.get(name)) await driver.forceRemove(name);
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
    const driver = defaultDriver;
    await tracker.track(() => driver.launch(image, name));
    const stoppedInit = await driver.exec(name, ['kill', '-STOP', '1']);
    expect(stoppedInit.exitCode).toBe(0);
    await expect(driver.stop(name, { timeoutSeconds: 1 })).rejects.toThrow();
    expect((await driver.get(name))?.status).toBe('running');
    await expect(driver.remove(name)).rejects.toThrow();
    expect((await driver.get(name))?.status).toBe('running');
    await driver.forceRemove(name);
  });
});
