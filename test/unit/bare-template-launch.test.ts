/** Launch ordering, authorization and failure boundaries against a recording driver. */
import { expect, it } from 'vitest';
import type { BareDriver } from '../../src/bare-driver.js';
import { parseBareTemplate, type BareTemplatePlan } from '../../src/bare/template.js';
import { launchBareTemplate } from '../../src/bare/template-launch.js';
import type { ExecResult } from '../../src/exec.js';
import type { GuestExecOptions } from '../../src/pod-driver.js';
import { parseApplyResult } from '../../src/settings.js';

const ok: ExecResult = { exitCode: 0, signal: null, stdout: '', stderr: '' };
const options = { folder: '/seed', allowHostCommands: true, probeWhenOmitted: 'none' } as const;

function plan(input: object): BareTemplatePlan {
  const parsed = parseBareTemplate(JSON.stringify(input));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
}

/** Answer account lookups and delegate template commands to the test. */
function fixture(
  settings: {
    kind?: BareDriver['kind'];
    fail?: 'create' | 'apply' | 'start';
    shell?: string;
    command?: (argv: readonly string[], env?: GuestExecOptions['env']) => Promise<ExecResult>;
  } = {},
) {
  const { kind = 'bare-linux', shell = '/bin/bash' } = settings;
  const calls: string[] = [];
  const environments: GuestExecOptions['env'][] = [];
  const step = (name: 'create' | 'apply' | 'start') => {
    calls.push(name);
    if (settings.fail === name) throw new Error(`${name} broke`);
    return Promise.resolve();
  };
  const driver = {
    kind,
    capabilities: () => ['nice'],
    create: async (folder: string, name: string, create?: object) => {
      await step('create');
      calls.push(`${folder}>${name}${create ? JSON.stringify(create) : ''}`);
    },
    apply: async () => {
      await step('apply');
      const parsed = parseApplyResult({ nice: { status: 'configured-only', reason: 'stored' } });
      if (!parsed.ok) throw new Error(parsed.error);
      return parsed.value;
    },
    start: () => step('start'),
    exec: async (_name: string, argv: readonly string[], input?: GuestExecOptions) => {
      const line = argv.join(' ');
      if (line === '/usr/bin/id -u') return { ...ok, stdout: '501\n' };
      if (line === '/usr/bin/getent passwd 501')
        return { ...ok, stdout: `dev:x:501:20:Dev:/home/dev:${shell}\n` };
      if (line === '/usr/bin/id -P 501')
        return { ...ok, stdout: `dev:********:501:20::0:0:Dev:/Users/dev:${shell}\n` };
      calls.push(line);
      environments.push(input?.env);
      return (await settings.command?.(argv, input?.env)) ?? ok;
    },
  } as unknown as BareDriver;
  return { driver, calls, environments };
}

it('creates from the caller folder, applies settings, starts, then runs stages in order', async () => {
  const { driver, calls } = fixture();
  const result = await launchBareTemplate(
    driver,
    plan({
      postStartCommand: 'last',
      onCreateCommand: ['./first', 'a b'],
      customizations: { 'container-pods': { settings: { nice: { action: 'set', value: 5 } } } },
    }),
    'work',
    { ...options, create: { metadata: { token: 't' } } },
  );
  expect(calls).toEqual([
    'create',
    '/seed>work{"metadata":{"token":"t"}}',
    'apply',
    'start',
    './first a b',
    '/bin/sh -c -- last',
  ]);
  expect(result.steps.map((step) => ('status' in step ? step.status : step.kind))).toEqual([
    'ok',
    'ok',
    'ok',
    'ok',
    'hook',
    'hook',
  ]);
  expect(result.applyResult).toEqual({ nice: { status: 'configured-only', reason: 'stored' } });
});

it.each([
  ['commands without authorization', { allowHostCommands: false }, 'allowHostCommands'],
  ['truthy authorization', { allowHostCommands: 'false' as never }, 'allowHostCommands'],
  ['an unstated probe', { probeWhenOmitted: undefined as never }, 'probeWhenOmitted'],
  ['an unknown probe', { probeWhenOmitted: 'toString' as never }, 'probeWhenOmitted'],
  ['a relative folder', { folder: 'seed' }, 'Invalid node path'],
])('refuses %s before contacting the node', async (_case, change, message) => {
  const { driver, calls } = fixture();
  await expect(
    launchBareTemplate(driver, plan({ onCreateCommand: 'true' }), 'work', {
      ...options,
      ...change,
    }),
  ).rejects.toThrow(message);
  expect(calls).toEqual([]);
});

it('refuses a copied plan and a setting the host cannot express before creation', async () => {
  const { driver, calls } = fixture();
  await expect(launchBareTemplate(driver, { ...plan({}) }, 'work', options)).rejects.toThrow(
    'parsed bare template',
  );
  for (const settings of [
    { memoryMax: { action: 'set', value: 1048576 } },
    { extensions: { nice: { action: 'set', value: 5 } } },
  ])
    await expect(
      launchBareTemplate(
        driver,
        plan({ customizations: { 'container-pods': { settings } } }),
        'work',
        options,
      ),
    ).rejects.toThrow('Unsupported bare template setting');
  expect(calls).toEqual([]);
});

it('launches a command-free plan without authorization or host commands', async () => {
  const { driver, calls } = fixture();
  await launchBareTemplate(driver, plan({}), 'work', { folder: '/seed', allowHostCommands: false });
  expect(calls).toEqual(['create', '/seed>work', 'start']);
});

it.each(['create', 'apply', 'start'] as const)('stops after a failed %s', async (fail) => {
  const { driver, calls } = fixture({ fail });
  const result = await launchBareTemplate(
    driver,
    plan({
      onCreateCommand: 'true',
      customizations: { 'container-pods': { settings: { nice: { action: 'set', value: 5 } } } },
    }),
    'work',
    options,
  );
  expect(calls.at(-1)).toBe(fail);
  expect(result.steps.at(-1)).toMatchObject({ kind: fail, status: 'failed' });
});

it.each(['dev', '501'])('accepts the host account declared as %s', async (remoteUser) => {
  const { driver, calls } = fixture();
  await launchBareTemplate(driver, plan({ remoteUser, onCreateCommand: 'go' }), 'work', options);
  expect(calls.at(-1)).toBe('/bin/sh -c -- go');
});

it('runs nothing when the template requires another user', async () => {
  const { driver, calls } = fixture();
  const result = await launchBareTemplate(
    driver,
    plan({ remoteUser: 'root', onCreateCommand: 'go' }),
    'work',
    options,
  );
  expect(calls.at(-1)).toBe('start');
  expect(result.steps.at(-1)).toMatchObject({ kind: 'user', status: 'failed' });
});

it.each([
  ['bare-linux', '/home/dev'],
  ['bare-macos', '/Users/dev'],
] as const)('layers account, probe and template environment on %s', async (kind, home) => {
  const { driver, calls, environments } = fixture({
    kind,
    command: (argv) => {
      const marker = /printf %s ([0-9a-f-]+);/.exec(argv[2] ?? '')?.[1];
      return Promise.resolve(
        marker
          ? {
              ...ok,
              stdout: `welcome\n${marker}PATH=/probed\0A=probe\0B=probe\0_=/usr/bin/env\0SHLVL=1\0OLDPWD=/\0${marker}`,
            }
          : ok,
      );
    },
  });
  await launchBareTemplate(
    driver,
    plan({ onCreateCommand: 'go', userEnvProbe: 'loginInteractiveShell', remoteEnv: { B: 'own' } }),
    'work',
    options,
  );
  expect(calls.at(-2)).toMatch(/^\/bin\/bash -lic /);
  expect(environments.at(-1)).toEqual({
    PATH: '/probed',
    A: 'probe',
    B: 'own',
    HOME: home,
    USER: 'dev',
    LOGNAME: 'dev',
    SHELL: '/bin/bash',
    LC_ALL: '',
  });
});

it('runs no commands after a failed probe or for an unrecognized shell', async () => {
  for (const settings of [
    { command: () => Promise.resolve({ ...ok, exitCode: 1 }) },
    { shell: '/usr/bin/fish' },
  ]) {
    const { driver, calls } = fixture(settings);
    const result = await launchBareTemplate(driver, plan({ onCreateCommand: 'go' }), 'work', {
      ...options,
      probeWhenOmitted: 'loginShell',
    });
    expect(calls).not.toContain('/bin/sh -c -- go');
    expect(result.steps.at(-1)).toMatchObject({ kind: 'user', status: 'failed' });
  }
});

it('finishes parallel siblings, then stops before the next stage on failure', async () => {
  const { driver, calls } = fixture({
    command: (argv) => Promise.resolve({ ...ok, exitCode: argv[3] === 'bad' ? 3 : 0 }),
  });
  const result = await launchBareTemplate(
    driver,
    plan({ onCreateCommand: { x: 'bad', y: 'good' }, postCreateCommand: 'never' }),
    'work',
    options,
  );
  expect(calls).not.toContain('/bin/sh -c -- never');
  expect(result.steps.slice(-2)).toMatchObject([
    { member: 'x', exitCode: 3 },
    { member: 'y', exitCode: 0 },
  ]);
});

it('continues after an interruption but not after an uncertain command', async () => {
  const interrupted = fixture({
    command: (argv) => Promise.resolve({ ...ok, exitCode: argv[3] === 'one' ? 130 : 0 }),
  });
  const uncertain = fixture({ command: () => Promise.reject(new Error('reply lost')) });
  const template = plan({ onCreateCommand: 'one', postCreateCommand: 'two' });
  await launchBareTemplate(interrupted.driver, template, 'work', options);
  const result = await launchBareTemplate(uncertain.driver, template, 'work', options);
  expect(interrupted.calls.at(-1)).toBe('/bin/sh -c -- two');
  expect(uncertain.calls.at(-1)).toBe('/bin/sh -c -- one');
  expect(result.steps.at(-1)).toMatchObject({ kind: 'hook', error: 'Host command failed' });
});
