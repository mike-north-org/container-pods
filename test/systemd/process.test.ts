import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { afterAll, it } from 'vitest';
import { createLocalExec } from '../../src/exec.js';
import type { Exec } from '../../src/exec.js';
import { parseSettings } from '../../src/settings.js';
import { launchSystemdProcess, observeSystemdProcess } from '../../src/process.js';

const local = createLocalExec();
const exec: Exec = (request) =>
  local({ command: 'sudo', args: [request.command, ...(request.args ?? [])] });
const unit = `container-pods-test-${randomUUID()}`;
const dropUnit = `container-pods-drop-${randomUUID()}`;
const path = `/tmp/${unit}`;
let created = false;

afterAll(async () => {
  if (created) await exec({ command: 'systemctl', args: ['stop', `${unit}.service`] });
  await exec({ command: 'rm', args: ['-rf', `/etc/systemd/system/${dropUnit}.service.d`] });
  await exec({ command: 'rm', args: ['-f', path, `${path}.exit`, `${path}.rounded`] });
});

it('verifies effective settings before the program and preserves a live invocation', async () => {
  const parsed = parseSettings({ nice: 7, cpuWeight: 321, memoryMax: 134217728 });
  if (!parsed.ok) throw new Error(parsed.error);
  const script = `IFS= read -r stat < /proc/self/stat; stat=\${stat##*) }; set -- $stat; shift 16; n=$1; cg=$(sed -n 's/^0:://p' /proc/self/cgroup); printf '%s %s %s' "$n" "$(cat /sys/fs/cgroup$cg/memory.max)" "$(cat /sys/fs/cgroup$cg/cpu.weight)" > "$1"`;
  // Keep the report path independently of the positional parameters used for stat.
  const program = `out=$1; ${script.replace('> "$1"', '> "$out"')}; while [ ! -e "$out.exit" ]; do sleep 0.1; done`;
  const options = {
    exec,
    unit,
    user: 'root',
    argv: ['/bin/sh', '-c', program, 'report', path],
    settings: parsed.value,
  };
  const handle = await launchSystemdProcess(options);
  created = true;
  for (let i = 0; i < 100; i++) {
    try {
      if (await readFile(path, 'utf8')) break;
    } catch {
      /* Wait for entry. */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(await readFile(path, 'utf8'), '7 134217728 321');
  assert.equal((await observeSystemdProcess(exec, handle)).status, 'running');
  await assert.rejects(launchSystemdProcess(options));
  assert.equal((await observeSystemdProcess(exec, handle)).status, 'running');
  await writeFile(`${path}.exit`, '');
  let stopped = false;
  for (let i = 0; i < 100; i++) {
    if ((await observeSystemdProcess(exec, handle)).status !== 'running') {
      stopped = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(stopped, 'controlled exit completes');
});

it('refuses a rounded memory limit', async () => {
  const parsed = parseSettings({ memoryMax: 134217729 });
  if (!parsed.ok) throw new Error(parsed.error);
  await assert.rejects(
    launchSystemdProcess({
      exec,
      unit: `${unit}-rounded`,
      user: 'root',
      argv: ['/usr/bin/touch', `${path}.rounded`],
      settings: parsed.value,
    }),
  );
  await assert.rejects(readFile(`${path}.rounded`));
});

it('refuses a fresh unit with an inherited drop-in', async () => {
  const dir = `/etc/systemd/system/${dropUnit}.service.d`;
  await exec({ command: 'mkdir', args: ['-p', dir] });
  await exec({
    command: 'sh',
    args: ['-c', 'printf "[Service]\\nNice=5\\n" > "$1/override.conf"', 'setup', dir],
  });
  await assert.rejects(
    launchSystemdProcess({ exec, unit: dropUnit, user: 'root', argv: ['/bin/true'] }),
  );
});
