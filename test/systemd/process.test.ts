import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { afterAll, it } from 'vitest';
import { createLocalExec } from '../../src/exec.js';
import type { Exec } from '../../src/exec.js';
import { parseSettings } from '../../src/settings.js';
import { launchSystemdProcess, observeSystemdProcess } from '../../src/process.js';

const local = createLocalExec();
const exec: Exec = (request) =>
  local({ command: 'sudo', args: [request.command, ...(request.args ?? [])] });
const unit = `container-pods-test-${randomUUID()}`;
let created = false;

afterAll(async () => {
  if (created) await exec({ command: 'systemctl', args: ['stop', `${unit}.service`] });
});

it('launches and observes one invocation and rejects a duplicate live unit', async () => {
  const parsed = parseSettings({ nice: 5, cpuWeight: 100, memoryMax: 134217728 });
  if (!parsed.ok) throw new Error(parsed.error);
  const options = {
    exec,
    unit,
    user: 'root',
    argv: ['/usr/bin/sleep', '3'],
    settings: parsed.value,
  };
  const handle = await launchSystemdProcess(options);
  created = true;
  assert.ok(handle.invocationId);
  assert.equal((await observeSystemdProcess(exec, handle)).status, 'running');
  await assert.rejects(launchSystemdProcess(options));
  await new Promise((resolve) => setTimeout(resolve, 4000));
  const observation = await observeSystemdProcess(exec, handle);
  assert.deepEqual(observation, { status: 'exited', code: 1, exitStatus: 0 });
});
