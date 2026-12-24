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
  await exec({
    command: 'rm',
    args: ['-f', path, `${path}.exit`, `${path}.rounded`, `${path}.aligned`, `${path}.drop`],
  });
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
  for (const key of ['nice', 'cpuWeight', 'memoryMax'] as const)
    assert.equal(handle.settings[key]?.status, 'enforced');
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
    const observation = await observeSystemdProcess(exec, handle);
    if (observation.status === 'exited') {
      stopped = true;
      break;
    }
    if (observation.status === 'unknown') {
      // A lost observation alone does not prove the controlled payload exited.
      const query = await exec({
        command: 'systemctl',
        args: ['show', `${unit}.service`, '--property=LoadState', '--value'],
      });
      assert.equal(query.exitCode, 0, 'manager query succeeds');
      if (query.stdout.trim() === 'not-found') {
        stopped = true;
        break;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(stopped, 'controlled exit completes');
});

it('refuses a rounded memory limit', async () => {
  const aligned = parseSettings({ memoryMax: 134217728 });
  if (!aligned.ok) throw new Error(aligned.error);
  await launchSystemdProcess({
    exec,
    unit: `${unit}-aligned`,
    user: 'root',
    argv: ['/usr/bin/touch', `${path}.aligned`],
    settings: aligned.value,
  });
  for (let i = 0; i < 100; i++) {
    try {
      await readFile(`${path}.aligned`);
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  await readFile(`${path}.aligned`);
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
  await assert.rejects(readFile(`${path}.rounded`), { code: 'ENOENT' });
  const journal = await exec({
    command: 'journalctl',
    args: ['-u', `${unit}-rounded.service`, '--no-pager'],
  });
  const pageSize = Number((await exec({ command: 'getconf', args: ['PAGESIZE'] })).stdout.trim());
  assert.ok(Number.isSafeInteger(pageSize) && pageSize > 0);
  assert.ok(
    journal.stdout.includes(
      `memoryMax mismatch: ${String(Math.floor(134217729 / pageSize) * pageSize)}`,
    ),
  );
});

it('does not report enforcement when an execution condition skips the verifier', async () => {
  const name = `${dropUnit}-condition`;
  const dir = `/etc/systemd/system/${name}.service.d`;
  assert.equal((await exec({ command: 'mkdir', args: ['-p', dir] })).exitCode, 0);
  try {
    assert.equal(
      (
        await exec({
          command: 'sh',
          args: [
            '-c',
            'printf "[Service]\\nExecCondition=/bin/false\\n" > "$1/override.conf"',
            'setup',
            dir,
          ],
        })
      ).exitCode,
      0,
    );
    const parsed = parseSettings({ nice: 7 });
    if (!parsed.ok) throw new Error(parsed.error);
    const handle = await launchSystemdProcess({
      exec,
      unit: name,
      user: 'root',
      argv: ['/usr/bin/touch', `${path}.condition`],
      settings: parsed.value,
    });
    assert.equal(handle.settings.nice?.status, 'configured-only');
    await assert.rejects(readFile(`${path}.condition`), { code: 'ENOENT' });
  } finally {
    await exec({ command: 'rm', args: ['-rf', dir] });
  }
});

it('does not report enforcement when a drop-in changes the readiness boundary', async () => {
  const name = `${dropUnit}-simple`;
  const dir = `/etc/systemd/system/${name}.service.d`;
  assert.equal((await exec({ command: 'mkdir', args: ['-p', dir] })).exitCode, 0);
  try {
    assert.equal(
      (
        await exec({
          command: 'sh',
          args: [
            '-c',
            'printf "[Service]\\nType=simple\\nNice=5\\n" > "$1/override.conf"',
            'setup',
            dir,
          ],
        })
      ).exitCode,
      0,
    );
    const parsed = parseSettings({ nice: 7 });
    if (!parsed.ok) throw new Error(parsed.error);
    const handle = await launchSystemdProcess({
      exec,
      unit: name,
      user: 'root',
      argv: ['/usr/bin/touch', `${path}.simple`],
      settings: parsed.value,
    });
    assert.equal(handle.settings.nice?.status, 'configured-only');
    await new Promise((resolve) => setTimeout(resolve, 500));
    await assert.rejects(readFile(`${path}.simple`), { code: 'ENOENT' });
  } finally {
    await exec({ command: 'rm', args: ['-rf', dir] });
  }
});

it('refuses a fresh unit with an inherited drop-in', async () => {
  const dir = `/etc/systemd/system/${dropUnit}.service.d`;
  assert.equal((await exec({ command: 'mkdir', args: ['-p', dir] })).exitCode, 0);
  assert.equal(
    (
      await exec({
        command: 'sh',
        args: ['-c', 'printf "[Service]\\nNice=5\\n" > "$1/override.conf"', 'setup', dir],
      })
    ).exitCode,
    0,
  );
  const parsed = parseSettings({ nice: 7 });
  if (!parsed.ok) throw new Error(parsed.error);
  await assert.rejects(
    launchSystemdProcess({
      exec,
      unit: dropUnit,
      user: 'root',
      argv: ['/usr/bin/touch', `${path}.drop`],
      settings: parsed.value,
    }),
  );
  await assert.rejects(readFile(`${path}.drop`), { code: 'ENOENT' });
  const journal = await exec({
    command: 'journalctl',
    args: ['-u', `${dropUnit}.service`, '--no-pager'],
  });
  assert.match(journal.stdout, /nice mismatch/);
});

it('reports a missing payload after readiness or an unknown collected invocation', async () => {
  const handle = await launchSystemdProcess({
    exec,
    unit: `${unit}-missing`,
    user: 'root',
    argv: ['/no-such-container-pods-executable'],
  });
  let observation = await observeSystemdProcess(exec, handle);
  for (let i = 0; i < 100 && observation.status === 'running'; i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    observation = await observeSystemdProcess(exec, handle);
  }
  if (observation.status === 'exited') {
    assert.equal(observation.code, 1);
    assert.equal(observation.exitStatus, 127);
  } else {
    let entry: { MESSAGE?: string; _SYSTEMD_INVOCATION_ID?: string } | undefined;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !entry) {
      const journal = await exec({
        command: 'journalctl',
        args: ['-u', `${unit}-missing.service`, '-o', 'json', '--no-pager'],
      });
      const entries = journal.stdout
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { MESSAGE?: string; _SYSTEMD_INVOCATION_ID?: string });
      entry = entries.find(
        (item) =>
          item.MESSAGE?.includes('/usr/bin/env:') &&
          item.MESSAGE.includes('/no-such-container-pods-executable'),
      );
      if (!entry) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(entry, 'missing payload failure was not logged');
    // Journal attribution can be unavailable for a quickly collected unit.
    if (entry._SYSTEMD_INVOCATION_ID) {
      assert.match(entry._SYSTEMD_INVOCATION_ID, /^[0-9a-f]{32}$/);
      if (handle.invocationId) assert.equal(entry._SYSTEMD_INVOCATION_ID, handle.invocationId);
    }
  }
});

it('finds a bare payload using the supplied PATH', async () => {
  const dir = `${path}-bin`;
  assert.equal((await exec({ command: 'mkdir', args: ['-p', dir] })).exitCode, 0);
  try {
    assert.equal(
      (
        await exec({
          command: 'sh',
          args: [
            '-c',
            'printf "#!/bin/sh\\n/usr/bin/touch %s\\n" "$2" > "$1/custom-payload"; chmod +x "$1/custom-payload"',
            'setup',
            dir,
            `${path}.path`,
          ],
        })
      ).exitCode,
      0,
    );
    await launchSystemdProcess({
      exec,
      unit: `${unit}-path`,
      user: 'root',
      argv: ['custom-payload'],
      env: { PATH: dir },
    });
    for (let i = 0; i < 100; i++) {
      try {
        await readFile(`${path}.path`);
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    await readFile(`${path}.path`);
  } finally {
    await exec({ command: 'rm', args: ['-rf', dir, `${path}.path`] });
  }
});

it('preserves quoted arguments and environment values through a transient unit', async () => {
  const output = `${path}.serialization`;
  const value = 'space "quote" \\slash %name $HOME';
  await launchSystemdProcess({
    exec,
    unit: `${unit}-serialization`,
    user: 'root',
    argv: [
      '/bin/sh',
      '-c',
      'out=$1; shift; printf "%s\\n" "$VALUE" "$@" > "$out"',
      'payload',
      output,
      value,
      '',
      ';',
      '--help',
    ],
    env: { VALUE: value },
  });
  for (let i = 0; i < 100; i++) {
    try {
      await readFile(output);
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  assert.equal(await readFile(output, 'utf8'), `${value}\n${value}\n\n;\n--help\n`);
  await exec({ command: 'rm', args: ['-f', output] });
});

it('allows a fast exit to have no invocation ID after collection', async () => {
  const handle = await launchSystemdProcess({
    exec,
    unit: `${unit}-fast`,
    user: 'root',
    argv: ['/bin/true'],
  });
  assert.ok(handle.invocationId === null || /^[0-9a-f]{32}$/.test(handle.invocationId));
  if (handle.invocationId === null)
    assert.equal((await observeSystemdProcess(exec, handle)).status, 'unknown');
});
