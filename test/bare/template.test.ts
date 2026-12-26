/** Launch templates against the real host account, shell and workspace. */
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createBareLinuxDriver, createBareMacosDriver } from '../../src/bare-driver.js';
import { parseBareTemplate } from '../../src/bare/template.js';
import { launchBareTemplate } from '../../src/bare/template-launch.js';
import { createLocalExec } from '../../src/exec.js';
import { bareTestPython } from '../support/bare-python.js';

let base: string;
beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'bare-template-')));
  await mkdir(join(base, 'root'));
  await mkdir(join(base, 'seed'));
  await writeFile(join(base, 'seed', 'input'), 'from folder');
});
afterEach(() => rm(base, { recursive: true, force: true }));

function driver(startFence = () => true) {
  const create = process.platform === 'darwin' ? createBareMacosDriver : createBareLinuxDriver;
  return create({
    exec: createLocalExec(),
    python: bareTestPython(),
    root: join(base, 'root'),
    startFence,
  });
}

function plan(input: object) {
  const parsed = parseBareTemplate(JSON.stringify(input));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
}

it.each(['none', 'loginShell', 'loginInteractiveShell'] as const)(
  'runs commands in the copied workspace as the host user with probe %s',
  async (userEnvProbe) => {
    const account = userInfo();
    const result = await launchBareTemplate(
      driver(),
      plan({
        remoteUser: account.username,
        userEnvProbe,
        remoteEnv: { MULTILINE: 'one\ntwo=three' },
        customizations: { 'container-pods': { settings: { nice: { action: 'set', value: 19 } } } },
        onCreateCommand:
          'cp input output && pwd > cwd && id -u > uid && ps -o nice= -p $$ > priority',
        updateContentCommand: ['/bin/sh', '-c', 'printf %s "$0" > argument', 'a  b'],
        postCreateCommand: {
          home: 'printf %s "$HOME" > home',
          value: 'printf %s "$MULTILINE" > value',
        },
      }),
      'work',
      { folder: join(base, 'seed'), allowHostCommands: true },
    );
    expect(
      result.steps.filter((step) => ('exitCode' in step ? step.exitCode !== 0 : 'error' in step)),
    ).toEqual([]);
    const workspace = join(base, 'root', 'work', 'workspace');
    const read = (name: string) => readFile(join(workspace, name), 'utf8');
    expect(await read('output')).toBe('from folder');
    expect(await read('cwd')).toBe(`${workspace}\n`);
    expect(await read('uid')).toBe(`${String(account.uid)}\n`);
    expect((await read('priority')).trim()).toBe('19');
    expect(await read('argument')).toBe('a  b');
    expect(await read('home')).toBe(account.homedir);
    expect(await read('value')).toBe('one\ntwo=three');
    await expect(readFile(join(base, 'seed', 'output'))).rejects.toMatchObject({ code: 'ENOENT' });
  },
);

it('leaves the started pod for the caller when a command fails', async () => {
  const pods = driver();
  const result = await launchBareTemplate(
    pods,
    plan({ onCreateCommand: 'exit 7', postCreateCommand: 'touch never' }),
    'work',
    { folder: join(base, 'seed'), allowHostCommands: true, probeWhenOmitted: 'none' },
  );
  expect(result.steps.at(-1)).toMatchObject({ hook: 'onCreateCommand', exitCode: 7 });
  expect((await pods.get('work'))?.status).toBe('running');
  await pods.stop('work', { timeoutSeconds: 1 });
  await pods.remove('work');
});

it('runs no template command when another account is required', async () => {
  const result = await launchBareTemplate(
    driver(),
    plan({ remoteUser: 'no-such-account', onCreateCommand: 'touch ran' }),
    'work',
    { folder: join(base, 'seed'), allowHostCommands: true, probeWhenOmitted: 'none' },
  );
  expect(result.steps.at(-1)).toMatchObject({ kind: 'user', status: 'failed' });
  await expect(readFile(join(base, 'root', 'work', 'workspace', 'ran'))).rejects.toMatchObject({
    code: 'ENOENT',
  });
});

it('continues after an observed interruption but not after a silent one', async () => {
  for (const [name, first, last] of [
    ['observed', 'echo output; kill -INT $$', 'postCreateCommand'],
    ['silent', 'kill -INT $$', 'onCreateCommand'],
  ] as const) {
    const result = await launchBareTemplate(
      driver(),
      plan({ onCreateCommand: first, postCreateCommand: 'true' }),
      name,
      { folder: join(base, 'seed'), allowHostCommands: true, probeWhenOmitted: 'none' },
    );
    expect(result.steps.at(-1)).toMatchObject({ hook: last });
  }
});

it('reports a refused start as not applied and runs no command', async () => {
  const result = await launchBareTemplate(
    driver(() => false),
    plan({ onCreateCommand: 'touch ran' }),
    'work',
    { folder: join(base, 'seed'), allowHostCommands: true, probeWhenOmitted: 'none' },
  );
  expect(result.steps.at(-1)).toMatchObject({
    kind: 'start',
    status: 'failed',
    outcome: 'not-applied',
  });
});
