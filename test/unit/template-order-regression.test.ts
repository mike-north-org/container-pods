/** Template effects are established before the first guest process starts. */
import { expect, it, vi } from 'vitest';
import { launchTemplate, parseTemplate } from '../../src/template.js';
import { parseApplyResult } from '../../src/settings.js';
import { createLxdDriver } from '../../src/lxd-driver.js';
import type { ExecRequest } from '../../src/exec.js';
import { templateExec } from '../support/template-exec.js';
import { FakeLxd } from '../support/fake-lxd.js';

it('persists LXD CPU weight before starting when live enforcement is unavailable', async () => {
  const fake = new FakeLxd('scope');
  const driver = createLxdDriver({ project: 'scope', canStart: () => true, exec: fake.exec });
  const parsed = parseTemplate(
    JSON.stringify({
      image: 'image',
      customizations: {
        'container-pods': { settings: { cpuWeight: { action: 'set', value: 500 } } },
      },
    }),
  );
  if (!parsed.ok) throw new Error(parsed.error);
  const result = await launchTemplate(driver, parsed.value, 'pod');
  const apply = result.steps.find((step) => step.kind === 'apply');
  expect(apply).toMatchObject({
    status: 'ok',
    applyResult: { cpuWeight: { status: 'configured-only' } },
  });
  expect(result.steps.at(-1)?.kind).toBe('start');
  const response = await fake.exec({
    command: 'env',
    args: ['LXC_ALIASES=1', 'lxc', 'query', '/1.0/instances/pod?project=scope'],
  });
  expect(
    (JSON.parse(response.stdout) as { config: Record<string, string> }).config['raw.lxc'],
  ).toBe('lxc.cgroup2.cpu.weight = 500');
});

it('writes a literal dash as structured project-scoped environment', async () => {
  const calls: ExecRequest[] = [];
  const fake = new FakeLxd('scope');
  const driver = createLxdDriver({
    project: 'scope',
    canStart: () => true,
    exec: (request) => {
      calls.push(request);
      return fake.exec(request);
    },
  });
  await driver.create('image', 'pod');
  await driver.setEnvironment('pod', { VALUE: '-' });
  const writes = calls.filter((call) => call.args?.includes('PATCH'));
  expect(writes).toHaveLength(1);
  expect(writes[0]?.args?.at(-1)).toBe('http://lxd/1.0/instances/pod?project=scope');
  expect(JSON.parse(String(writes[0]?.stdin))).toEqual({
    config: { 'environment.VALUE': '-' },
    description: 'existing description',
  });
});

it('passes through caller-owned errors from an environment write unchanged', async () => {
  const cause = new Error('provider rejected secret-token');
  const driver = createLxdDriver({
    project: 'scope',
    canStart: () => true,
    exec: () => Promise.reject(cause),
  });
  const error: unknown = await driver
    .setEnvironment('pod', { TOKEN: 'secret-token' })
    .catch((caught: unknown) => caught);
  expect(error).toMatchObject({ outcome: 'not-applied', cause });
  expect(cause.message).toBe('provider rejected secret-token');
});

it.each(['mount', 'environment', 'apply', 'start', 'hook'] as const)(
  'retains the created instance after %s fails',
  async (failure) => {
    const events: string[] = [];
    const fail = (step: string): Promise<void> => {
      events.push(step);
      return step === failure ? Promise.reject(new Error('injected')) : Promise.resolve();
    };
    const applied = parseApplyResult({});
    if (!applied.ok) throw new Error(applied.error);
    const instances = new Map<string, 'stopped' | 'running'>();
    const driver = {
      create: vi.fn(async (_image: string, name: string) => {
        await fail('create');
        instances.set(name, 'stopped');
      }),
      start: vi.fn(async (name: string) => {
        await fail('start');
        instances.set(name, 'running');
      }),
      remove: vi.fn((name: string) => {
        instances.delete(name);
        return Promise.resolve();
      }),
      addDiskDevice: vi.fn(() => fail('mount')),
      setEnvironment: vi.fn(() => fail('environment')),
      apply: vi.fn(async () => {
        await fail('apply');
        return applied.value;
      }),
      getConfiguredEnvironment: () => Promise.resolve({}),
      execTerminal(name: string, argv: readonly string[]) {
        return this.exec(name, argv);
      },
      exec: vi.fn(
        templateExec(async () => {
          await fail('hook');
          return { exitCode: 0, signal: null, stdout: '', stderr: '' };
        }),
      ),
    };
    const parsed = parseTemplate(
      JSON.stringify({
        image: 'image',
        mounts: [{ type: 'bind', source: '/a', target: '/b' }],
        containerEnv: { A: '-' },
        customizations: { 'container-pods': { settings: {} } },
        onCreateCommand: 'true',
        postStartCommand: 'later',
      }),
    );
    if (!parsed.ok) throw new Error(parsed.error);
    const result = await launchTemplate(driver, parsed.value, 'pod');
    expect(events[0]).toBe('create');
    expect(events.at(-1)).toBe(failure);
    expect(result.steps.at(-1)?.kind).toBe(failure);
    const failed = result.steps.at(-1);
    if (failure === 'hook') expect(failed).toMatchObject({ outcome: 'indeterminate' });
    else expect(failed).toMatchObject({ providerDiagnostic: 'injected' });
    if (!failed || !('error' in failed)) throw new Error('Expected failed step');
    expect(failed.error).not.toContain('injected');
    expect(instances.get('pod')).toBe(failure === 'hook' ? 'running' : 'stopped');
    expect(driver.remove).not.toHaveBeenCalled();
  },
);

it('does not start if the apply result omits a requested outcome', async () => {
  const applied = parseApplyResult({});
  if (!applied.ok) throw new Error(applied.error);
  const driver = {
    create: vi.fn(() => Promise.resolve()),
    start: vi.fn(() => Promise.resolve()),
    addDiskDevice: vi.fn(() => Promise.resolve()),
    setEnvironment: vi.fn(() => Promise.resolve()),
    apply: vi.fn(() => Promise.resolve(applied.value)),
    exec: vi.fn(() => Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' })),
  };
  const parsed = parseTemplate(
    JSON.stringify({
      image: 'image',
      customizations: {
        'container-pods': { settings: { cpuWeight: { action: 'set', value: 100 } } },
      },
    }),
  );
  if (!parsed.ok) throw new Error(parsed.error);
  const result = await launchTemplate(driver, parsed.value, 'pod');
  expect(driver.start).not.toHaveBeenCalled();
  expect(result.steps.at(-1)).toMatchObject({
    kind: 'apply',
    status: 'failed',
    applyResult: applied.value,
  });
});

it('creates, configures and applies before the fenced start', async () => {
  const events: string[] = [];
  const applied = parseApplyResult({ memoryMax: { status: 'configured-only', reason: 'stopped' } });
  if (!applied.ok) throw new Error(applied.error);
  const driver = {
    create: vi.fn(() => {
      events.push('create');
      return Promise.resolve();
    }),
    start: vi.fn(() => {
      events.push('start');
      return Promise.resolve();
    }),
    addDiskDevice: vi.fn(() => {
      events.push('mount');
      return Promise.resolve();
    }),
    setEnvironment: vi.fn(() => {
      events.push('environment');
      return Promise.resolve();
    }),
    apply: vi.fn(() => {
      events.push('apply');
      return Promise.resolve(applied.value);
    }),
    getConfiguredEnvironment: () => Promise.resolve({}),
    execTerminal(name: string, argv: readonly string[]) {
      return this.exec(name, argv);
    },
    exec: vi.fn(
      templateExec(() => {
        events.push('hook');
        return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
      }),
    ),
  };
  const parsed = parseTemplate(
    JSON.stringify({
      image: 'image',
      mounts: [{ type: 'bind', source: '/a', target: '/b' }],
      containerEnv: { VALUE: '-' },
      customizations: {
        'container-pods': { settings: { memoryMax: { action: 'set', value: 4096 } } },
      },
      onCreateCommand: 'true',
    }),
  );
  if (!parsed.ok) throw new Error(parsed.error);
  const result = await launchTemplate(driver, parsed.value, 'pod');
  expect(events).toEqual(['create', 'mount', 'environment', 'apply', 'start', 'hook']);
  expect(driver.setEnvironment).toHaveBeenCalledWith('pod', { VALUE: '-' });
  expect(result.steps.at(-1)).toMatchObject({ kind: 'hook', command: ['/bin/sh', '-c', 'true'] });
  expect(result.applyResult).toBe(applied.value);
});

it.each(['failed', 'unsupported', 'conflict'] as const)(
  'does not start after an %s setting',
  async (status) => {
    const applied = parseApplyResult({
      cpuWeight:
        status === 'failed' ? { status, error: 'failure' } : { status, reason: 'unsupported' },
    });
    if (!applied.ok) throw new Error(applied.error);
    const driver = {
      create: vi.fn(async () => {}),
      start: vi.fn(async () => {}),
      addDiskDevice: vi.fn(async () => {}),
      setEnvironment: vi.fn(async () => {}),
      apply: vi.fn(() => Promise.resolve(applied.value)),
      exec: vi.fn(() => Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' })),
    };
    const parsed = parseTemplate(
      JSON.stringify({
        image: 'image',
        customizations: {
          'container-pods': { settings: { cpuWeight: { action: 'set', value: 100 } } },
        },
        onCreateCommand: 'true',
        postCreateCommand: 'true',
        postStartCommand: 'true',
      }),
    );
    if (!parsed.ok) throw new Error(parsed.error);
    const result = await launchTemplate(driver, parsed.value, 'pod');
    expect(driver.create).toHaveBeenCalledOnce();
    expect(driver.start).not.toHaveBeenCalled();
    expect(driver.exec).not.toHaveBeenCalled();
    expect(result.applyResult).toBe(applied.value);
  },
);

it('starts named hooks concurrently and reports names before skipping the next stage', async () => {
  const started: string[] = [];
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const driver = {
    create: vi.fn(async () => {}),
    start: vi.fn(async () => {}),
    addDiskDevice: vi.fn(async () => {}),
    setEnvironment: vi.fn(async () => {}),
    apply: vi.fn(),
    getConfiguredEnvironment: () => Promise.resolve({}),
    execTerminal(name: string, argv: readonly string[]) {
      return this.exec(name, argv);
    },
    exec: vi.fn(
      templateExec(async (argv: readonly string[]) => {
        started.push(argv[0] ?? '');
        if (argv[0] === 'first') await gate;
        else release?.();
        return { exitCode: argv[0] === 'second' ? 7 : 0, signal: null, stdout: '', stderr: '' };
      }),
    ),
  };
  const parsed = parseTemplate(
    JSON.stringify({
      image: 'image',
      onCreateCommand: { a: ['first'], b: ['second'] },
      postCreateCommand: ['later'],
    }),
  );
  if (!parsed.ok) throw new Error(parsed.error);
  const result = await launchTemplate(driver, parsed.value, 'pod');
  expect(started).toEqual(['first', 'second']);
  expect(result.steps.filter((step) => step.kind === 'hook')).toMatchObject([
    { hook: 'onCreateCommand', member: 'a', exitCode: 0 },
    { hook: 'onCreateCommand', member: 'b', exitCode: 7 },
  ]);
});
