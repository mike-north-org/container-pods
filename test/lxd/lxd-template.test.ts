/** A template's bind mount and hook must work on an actual LXD instance.
 * @see https://containers.dev/implementors/json_reference/
 * @see https://containers.dev/implementors/spec/
 * @see https://github.com/devcontainers/cli/blob/main/src/spec-common/injectHeadless.ts
 */
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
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
    const home = join(directory, 'home');
    await mkdir(home, { mode: 0o777 });
    await chmod(home, 0o777);
    await writeFile(join(home, '.profile'), 'export TEMPLATE_PROBED=from_profile\n');
    await writeFile(
      join(directory, 'passwd'),
      'root:x:0:0:root:/root:/bin/bash\ndev:x:1234:1235:Dev:/home/dev:/bin/sh\n',
    );
    await writeFile(join(directory, 'group'), 'root:x:0:\ndev:x:1235:\nextra:x:1236:dev\n');
    const template = parseTemplate(
      JSON.stringify({
        image: process.env.CONTAINER_PODS_TEST_IMAGE ?? 'ubuntu-minimal:24.04',
        remoteUser: 'dev',
        mounts: [
          { source: join(directory, 'passwd'), target: '/etc/passwd', readonly: true },
          { source: join(directory, 'group'), target: '/etc/group', readonly: true },
          { source: home, target: '/home/dev' },
        ],
        onCreateCommand: 'id -u; id -g; id -G; printf "%s\\n" "$TEMPLATE_PROBED"; pwd',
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
    expect(lines[2]?.split(/\s+/)).toContain('1236');
    expect(lines[3]).toBe('from_profile');
    expect(lines[4]).toBe('/home/dev');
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
        onCreateCommand: `nohup systemd-socket-activate --accept --inetd --listen=127.0.0.1:${String(port)} /bin/cat </dev/null >/tmp/template-service.log 2>&1 & n=0; until grep -q 'Listening on' /tmp/template-service.log; do n=$((n + 1)); [ "$n" -lt 100 ] || exit 1; sleep 0.1; done`,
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
    expect(result.steps.some((step) => step.kind === 'hook')).toBe(false);
    expect(await driver.get(name)).toBeDefined();
  } finally {
    try {
      if (await driver.get(name)) await driver.forceRemove(name);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        }),
      );
    }
  }
}, 180000);
