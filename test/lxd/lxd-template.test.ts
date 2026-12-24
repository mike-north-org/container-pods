/** A template's bind mount and hook must work on an actual LXD instance.
 * @see https://containers.dev/implementors/json_reference/
 * @see https://containers.dev/implementors/spec/
 * @see https://github.com/devcontainers/cli/blob/main/src/spec-common/injectHeadless.ts
 * @see https://github.com/devcontainers/cli/blob/main/src/spec-common/injectHeadless.ts#L470-L485
 */
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConnection, createServer } from 'node:net';
import { expect, it } from 'vitest';
import {
  createLocalExec,
  createLxdDriver,
  launchTemplate,
  parseTemplate,
} from '../../src/index.js';

it('launches a template with a read-only bind and a hook', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ctp-template-'));
  const name = `ctp-template-${randomBytes(8).toString('hex')}`;
  const driver = createLxdDriver({
    exec: createLocalExec(),
    project: 'default',
    canStart: () => true,
  });
  try {
    await writeFile(join(directory, 'marker'), 'example');
    await chmod(directory, 0o755);
    const template = parseTemplate(
      JSON.stringify({
        image: process.env.CONTAINER_PODS_TEST_IMAGE ?? 'ubuntu-minimal:24.04',
        mounts: [{ type: 'bind', source: directory, target: '/mnt/example', readonly: true }],
        containerEnv: { TEMPLATE_VALUE: '-' },
        onCreateCommand: ['cat', '/mnt/example/marker'],
      }),
    );
    if (!template.ok) throw new Error(template.error);
    const result = await launchTemplate(driver, template.value, name);
    expect(result.steps.map((step) => step.kind)).toEqual([
      'create',
      'mount',
      'environment',
      'start',
      'user',
      'hook',
    ]);
    expect(result.steps.at(-1)).toMatchObject({ kind: 'hook', exitCode: 0, stdout: 'example' });
    const write = await driver.exec(name, ['/bin/sh', '-c', 'echo denied > /mnt/example/marker']);
    expect(write.exitCode).not.toBe(0);
    const mount = await driver.exec(name, [
      '/bin/sh',
      '-c',
      'awk \'$5 == "/mnt/example" {print $6}\' /proc/self/mountinfo',
    ]);
    expect(mount.exitCode).toBe(0);
    expect(mount.stdout.trim().split(',')).toContain('ro');
    const env = await driver.exec(name, ['/bin/sh', '-c', 'printf %s "$TEMPLATE_VALUE"']);
    expect(env.exitCode).toBe(0);
    expect(env.stdout).toBe('-');
  } finally {
    try {
      if (await driver.get(name)) await driver.forceRemove(name);
      expect(await driver.get(name)).toBeUndefined();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}, 180000);

it('preserves argv and executes a script without a shebang', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ctp-argv-'));
  const name = `ctp-template-${randomBytes(8).toString('hex')}`;
  const driver = createLxdDriver({
    exec: createLocalExec(),
    project: 'default',
    canStart: () => true,
  });
  try {
    await chmod(directory, 0o755);
    await writeFile(
      join(directory, 'report'),
      '#!/bin/sh\nfor arg do printf "%s" "$arg" | base64 -w0; printf "\\n"; done\n',
      {
        mode: 0o755,
      },
    );
    await writeFile(join(directory, 'no-shebang'), 'printf shell-fallback\n', { mode: 0o755 });
    const template = parseTemplate(
      JSON.stringify({
        image: process.env.CONTAINER_PODS_TEST_IMAGE ?? 'ubuntu-minimal:24.04',
        mounts: [{ type: 'bind', source: directory, target: '/mnt/argv', readonly: true }],
        onCreateCommand: ['/mnt/argv/report', '', '-n', 'with space', 'line one\nline two'],
        updateContentCommand: ['/mnt/argv/no-shebang'],
      }),
    );
    if (!template.ok) throw new Error(template.error);
    const result = await launchTemplate(driver, template.value, name);
    const hooks = result.steps.filter((step) => step.kind === 'hook');
    expect(hooks).toHaveLength(2);
    expect(hooks[0]).toMatchObject({ hook: 'onCreateCommand', exitCode: 0 });
    if (!hooks[0] || !('stdout' in hooks[0])) throw new Error('Missing argv output');
    expect(hooks[0].stdout.replace(/\r\n/g, '\n')).toBe(
      '\nLW4=\nd2l0aCBzcGFjZQ==\nbGluZSBvbmUKbGluZSB0d28=\n',
    );
    expect(hooks[1]).toMatchObject({
      hook: 'updateContentCommand',
      exitCode: 0,
      stdout: 'shell-fallback',
    });
  } finally {
    try {
      if (await driver.get(name)) await driver.forceRemove(name);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}, 180000);

it('fails before a hook when its account home does not exist', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ctp-missing-home-'));
  const name = `ctp-template-${randomBytes(8).toString('hex')}`;
  const driver = createLxdDriver({
    exec: createLocalExec(),
    project: 'default',
    canStart: () => true,
  });
  try {
    await chmod(directory, 0o755);
    await writeFile(
      join(directory, 'passwd'),
      'root:x:0:0:root:/root:/bin/sh\ndev:x:1234:1235:Dev:/nonexistent-ctp-home:/bin/sh\n',
    );
    const template = parseTemplate(
      JSON.stringify({
        image: process.env.CONTAINER_PODS_TEST_IMAGE ?? 'ubuntu-minimal:24.04',
        remoteUser: 'dev',
        userEnvProbe: 'none',
        mounts: [
          {
            type: 'bind',
            source: join(directory, 'passwd'),
            target: '/etc/passwd',
            readonly: true,
          },
        ],
        onCreateCommand: ['printf', 'must-not-run'],
      }),
    );
    if (!template.ok) throw new Error(template.error);
    const result = await launchTemplate(driver, template.value, name);
    expect(
      result.steps.some(
        (step) => step.kind === 'hook' && 'stdout' in step && step.stdout.includes('must-not-run'),
      ),
    ).toBe(false);
    expect(result.steps.at(-1)).toMatchObject({ kind: 'user', status: 'failed' });
    const last = result.steps.at(-1);
    if (!last || !('error' in last)) throw new Error('Missing preparation failure');
    expect(last.error).not.toContain('/nonexistent-ctp-home');
    expect(last.providerDiagnostic).toContain('/nonexistent-ctp-home');
  } finally {
    try {
      if (await driver.get(name)) await driver.forceRemove(name);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}, 180000);

it('preserves explicit PWD when running a hook', async () => {
  const name = `ctp-template-${randomBytes(8).toString('hex')}`;
  const driver = createLxdDriver({
    exec: createLocalExec(),
    project: 'default',
    canStart: () => true,
  });
  try {
    const template = parseTemplate(
      JSON.stringify({
        image: process.env.CONTAINER_PODS_TEST_IMAGE ?? 'ubuntu-minimal:24.04',
        userEnvProbe: 'none',
        remoteEnv: { PWD: '/explicit/value' },
        onCreateCommand: ['/usr/bin/printenv', 'PWD'],
      }),
    );
    if (!template.ok) throw new Error(template.error);
    const result = await launchTemplate(driver, template.value, name);
    const hook = result.steps.at(-1);
    expect(hook).toMatchObject({ kind: 'hook', exitCode: 0 });
    if (!hook || !('stdout' in hook)) throw new Error('Missing PWD output');
    expect(hook.stdout.replace(/\r\n/g, '\n')).toBe('/explicit/value\n');
  } finally {
    if (await driver.get(name)) await driver.forceRemove(name);
  }
}, 180000);

it('runs lifecycle commands with a terminal', async () => {
  const name = `ctp-template-${randomBytes(8).toString('hex')}`;
  const driver = createLxdDriver({
    exec: createLocalExec(),
    project: 'default',
    canStart: () => true,
  });
  try {
    const template = parseTemplate(
      JSON.stringify({
        image: process.env.CONTAINER_PODS_TEST_IMAGE ?? 'ubuntu-minimal:24.04',
        onCreateCommand: 'test -t 0 && test -t 1 && test -t 2',
      }),
    );
    if (!template.ok) throw new Error(template.error);
    const result = await launchTemplate(driver, template.value, name);
    expect(result.steps.at(-1)).toMatchObject({ kind: 'hook', exitCode: 0 });
  } finally {
    if (await driver.get(name)) await driver.forceRemove(name);
  }
}, 180000);

it('runs hooks with the remote user groups and probed shell environment', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ctp-account-'));
  const name = `ctp-template-${randomBytes(8).toString('hex')}`;
  const driver = createLxdDriver({
    exec: createLocalExec(),
    project: 'default',
    canStart: () => true,
  });
  try {
    await chmod(directory, 0o755);
    const debugPrefix = `/tmp/ctp-debug-${randomBytes(8).toString('hex')}`;
    const home = join(directory, 'home');
    await mkdir(home, { mode: 0o777 });
    await chmod(home, 0o777);
    await writeFile(
      join(home, '.profile'),
      `export TEMPLATE_PROBED=from_profile\nexport LD_DEBUG=files\nexport LD_DEBUG_OUTPUT=${debugPrefix}-probe\n`,
    );
    await writeFile(
      join(directory, 'passwd'),
      'root:x:0:0:root:/root:/bin/bash\nfirst:x:1234:1237:First:/home/first:/bin/sh\ndev:x:1234:1235:Dev:/home/dev:/bin/sh\n',
    );
    await writeFile(
      join(directory, 'group'),
      'root:x:0:\ndev:x:1235:\nextra:x:1236:dev\nother:x:1237:first\n',
    );
    const template = parseTemplate(
      JSON.stringify({
        image: process.env.CONTAINER_PODS_TEST_IMAGE ?? 'ubuntu-minimal:24.04',
        remoteUser: 'dev',
        remoteEnv: { LD_DEBUG: 'files', LD_DEBUG_OUTPUT: `${debugPrefix}-remote` },
        mounts: [
          {
            type: 'bind',
            source: join(directory, 'passwd'),
            target: '/etc/passwd',
            readonly: true,
          },
          { type: 'bind', source: join(directory, 'group'), target: '/etc/group', readonly: true },
          { type: 'bind', source: home, target: '/home/dev' },
        ],
        onCreateCommand:
          'id -u; id -g; awk \'/^Groups:/ { for (i=2; i<=NF; i++) printf "%s%s", i==2 ? "" : " ", $i; print "" }\' /proc/self/status; printf "%s\\n" "$TEMPLATE_PROBED" "$HOME" "$LD_DEBUG_OUTPUT"; pwd',
      }),
    );
    if (!template.ok) throw new Error(template.error);
    const result = await launchTemplate(driver, template.value, name);
    const hook = result.steps.at(-1);
    expect(hook).toMatchObject({ kind: 'hook', exitCode: 0 });
    if (!hook || !('stdout' in hook)) throw new Error('Missing hook output');
    const lines = hook.stdout.trim().split(/\r?\n/);
    expect(lines[0]).toBe('1234');
    expect(lines[1]).toBe('1235');
    expect(lines[2]?.split(/\s+/).sort()).toEqual(['1235', '1236']);
    expect(lines[3]).toBe('from_profile');
    expect(lines[4]).toBe('/home/dev');
    expect(lines[5]).toBe(`${debugPrefix}-remote`);
    expect(lines[6]).toBe('/home/dev');
    for (const suffix of ['probe', 'remote']) {
      const check = await driver.exec(name, [
        '/bin/sh',
        '-c',
        `set -- ${debugPrefix}-${suffix}.*; [ -f "$1" ] || exit 1; for file do stat -c %u "$file"; done`,
      ]);
      expect(check.exitCode).toBe(0);
      expect(
        check.stdout
          .trim()
          .split(/\s+/)
          .every((uid) => uid === '1234'),
      ).toBe(true);
    }
  } finally {
    try {
      if (await driver.get(name)) await driver.forceRemove(name);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}, 180000);

it('forwards a node loopback port to a guest loopback service', async () => {
  const reservation = createServer();
  await new Promise<void>((resolve, reject) => {
    reservation.once('error', reject);
    reservation.listen(0, '127.0.0.1', resolve);
  });
  const address = reservation.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP address');
  const port = address.port;
  await new Promise<void>((resolve, reject) =>
    reservation.close((error) => {
      if (error) reject(error);
      else resolve();
    }),
  );
  const name = `ctp-template-${randomBytes(8).toString('hex')}`;
  const driver = createLxdDriver({
    exec: createLocalExec(),
    project: 'default',
    canStart: () => true,
  });
  try {
    const template = parseTemplate(
      JSON.stringify({
        image: process.env.CONTAINER_PODS_TEST_IMAGE ?? 'ubuntu-minimal:24.04',
        forwardPorts: [port],
        onCreateCommand: `nohup systemd-socket-activate --accept --inetd --listen=127.0.0.1:${String(port)} /bin/cat </dev/null >/ctp-template-service.log 2>&1 & n=0; until grep -q 'Listening on' /ctp-template-service.log; do n=$((n + 1)); [ "$n" -lt 100 ] || exit 1; sleep 0.1; done`,
      }),
    );
    if (!template.ok) throw new Error(template.error);
    const result = await launchTemplate(driver, template.value, name);
    expect(result.steps.at(-1)).toMatchObject({ kind: 'hook', exitCode: 0 });
    const response = await new Promise<string>((resolve, reject) => {
      const socket = createConnection({ host: '127.0.0.1', port });
      socket.setTimeout(10000, () => socket.destroy(new Error('Forwarded connection timed out')));
      socket.once('error', reject);
      socket.once('connect', () => socket.write('hello\n'));
      socket.once('data', (data) => {
        socket.destroy();
        resolve(data.toString());
      });
    });
    expect(response).toBe('hello\n');
    const external = Object.values(networkInterfaces())
      .flatMap((entries) => entries ?? [])
      .find((entry) => entry.family === 'IPv4' && !entry.internal);
    if (!external) throw new Error('No non-loopback IPv4 address for binding test');
    const error = await new Promise<NodeJS.ErrnoException>((resolve, reject) => {
      const socket = createConnection({ host: external.address, port });
      socket.setTimeout(10000, () => socket.destroy(new Error('Connection timed out')));
      socket.once('error', resolve);
      socket.once('connect', () => {
        socket.destroy();
        reject(new Error('Unexpected non-loopback connection'));
      });
    });
    expect(error.code).toBe('ECONNREFUSED');
  } finally {
    if (await driver.get(name)) await driver.forceRemove(name);
  }
}, 180000);

it('reports a busy forwarded port at start without running hooks', async () => {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP address');
  const name = `ctp-template-${randomBytes(8).toString('hex')}`;
  const driver = createLxdDriver({
    exec: createLocalExec(),
    project: 'default',
    canStart: () => true,
  });
  try {
    const template = parseTemplate(
      JSON.stringify({
        image: process.env.CONTAINER_PODS_TEST_IMAGE ?? 'ubuntu-minimal:24.04',
        forwardPorts: [address.port],
        onCreateCommand: 'exit 99',
      }),
    );
    if (!template.ok) throw new Error(template.error);
    const result = await launchTemplate(driver, template.value, name);
    expect(result.steps.at(-1)).toMatchObject({ kind: 'start', status: 'failed' });
    const failure = result.steps.at(-1);
    if (!failure || !('error' in failure) || !failure.error)
      throw new Error('Missing start failure');
    expect(failure.error).not.toContain(String(address.port));
    expect(failure.providerDiagnostic).toContain(String(address.port));
    expect(result.steps.some((step) => step.kind === 'hook')).toBe(false);
    expect(await driver.get(name)).toBeDefined();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      }),
    );
    await driver.start(name);
  } finally {
    try {
      if (await driver.get(name)) await driver.forceRemove(name);
    } finally {
      if (server.listening)
        await new Promise<void>((resolve, reject) =>
          server.close((error) => {
            if (error) reject(error);
            else resolve();
          }),
        );
    }
  }
}, 180000);
