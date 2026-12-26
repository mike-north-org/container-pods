/** Launch reports ordered effects and stops after a failing hook. */
import { expect, it, vi } from 'vitest';
import { launchTemplate, parseTemplate } from '../../src/template.js';
import { parseApplyResult } from '../../src/settings.js';
import { createLxdDriver } from '../../src/lxd-driver.js';
import { MutationError } from '../../src/mutation-error.js';
import type { ExecRequest } from '../../src/exec.js';
import { FakeLxd } from '../support/fake-lxd.js';
import { templateExec } from '../support/template-exec.js';

it.each(['before', 'after'] as const)('classifies hook failure %s dispatch', async (where) => {
  const invoke = templateExec(() =>
    Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' }),
  );
  const driver = {
    create: async () => {},
    start: async () => {},
    addDiskDevice: async () => {},
    setEnvironment: async () => {},
    getConfiguredEnvironment: () => Promise.resolve({}),
    apply: vi.fn(),
    exec: invoke,
    ...(where === 'after' ? { execTerminal: () => Promise.reject(new Error('lost')) } : {}),
  };
  const template = parseTemplate('{"image":"image","onCreateCommand":"true"}');
  if (!template.ok) throw new Error(template.error);
  const step = (await launchTemplate(driver, template.value, 'pod')).steps.at(-1);
  expect(step).toMatchObject({
    kind: 'hook',
    outcome: where === 'before' ? 'not-applied' : 'indeterminate',
  });
});

it('reports an ignored request to update the remote user UID', () => {
  const template = parseTemplate('{"image":"image","updateRemoteUserUID":true}');
  if (!template.ok) throw new Error(template.error);
  expect(template.value.ignoredKeys).toContain('updateRemoteUserUID');
});

it('reports a missing proxy capability before dispatch', async () => {
  const template = parseTemplate('{"image":"image","forwardPorts":[8080]}');
  if (!template.ok) throw new Error(template.error);
  const driver = {
    create: async () => {},
    start: async () => {},
    addDiskDevice: async () => {},
    setEnvironment: async () => {},
    apply: vi.fn(),
    exec: vi.fn(),
  };
  expect((await launchTemplate(driver, template.value, 'pod')).steps.at(-1)).toMatchObject({
    kind: 'proxy',
    status: 'failed',
    outcome: 'not-applied',
  });
});

it.each([false, true])(
  'guards lazy capability lookup when options supplied: %s',
  async (withOptions) => {
    const template = parseTemplate('{"image":"image"}');
    if (!template.ok) throw new Error(template.error);
    const driver = {
      create: vi.fn(() => Promise.resolve()),
      get createWithOptions(): never {
        throw new Error('secret');
      },
      start: vi.fn(() => Promise.resolve()),
      addDiskDevice: vi.fn(),
      setEnvironment: vi.fn(),
      apply: vi.fn(),
      exec: vi.fn(),
    };
    const result = await launchTemplate(
      driver,
      template.value,
      'pod',
      withOptions ? { create: { config: { 'user.key': 'secret' } } } : undefined,
    );
    expect(result.steps[0]).toMatchObject(
      withOptions
        ? { kind: 'create', status: 'failed', error: 'Creation with options failed' }
        : { kind: 'create', status: 'ok' },
    );
    expect(driver.create).toHaveBeenCalledTimes(withOptions ? 0 : 1);
    if (withOptions)
      expect(result.steps[0]).toMatchObject({
        error: 'Creation with options failed',
        providerDiagnostic: 'secret',
      });
  },
);

it('refuses creation options when the driver cannot honor them', async () => {
  const driver = {
    create: vi.fn(() => Promise.resolve()),
    start: vi.fn(() => Promise.resolve()),
    addDiskDevice: vi.fn(() => Promise.resolve()),
    setEnvironment: vi.fn(() => Promise.resolve()),
    apply: vi.fn(),
    exec: vi.fn(),
  };
  const template = parseTemplate('{"image":"image"}');
  if (!template.ok) throw new Error(template.error);
  const result = await launchTemplate(driver, template.value, 'pod', {
    create: { config: { 'user.marker': 'value' } },
  });
  expect(result.steps).toMatchObject([
    {
      kind: 'create',
      status: 'failed',
      error: 'Create options are not supported by this driver',
      outcome: 'not-applied',
    },
  ]);
  expect(driver.create).not.toHaveBeenCalled();
});

it.each(['not-applied', 'failed', 'indeterminate', undefined] as const)(
  'records the outcome of a failed step: %s',
  async (outcome) => {
    const failure = outcome
      ? new MutationError(outcome, 'start failed')
      : new Error('unclassified');
    const driver = {
      create: vi.fn(() => Promise.resolve()),
      start: vi.fn(() => Promise.reject(failure)),
      addDiskDevice: vi.fn(),
      setEnvironment: vi.fn(),
      apply: vi.fn(),
      exec: vi.fn(),
    };
    const template = parseTemplate('{"image":"image"}');
    if (!template.ok) throw new Error(template.error);
    const step = (await launchTemplate(driver, template.value, 'pod')).steps.at(-1);
    expect(step).toMatchObject({ kind: 'start', status: 'failed' });
    expect(step && 'outcome' in step ? step.outcome : undefined).toBe(outcome);
  },
);

it('distinguishes an uncertain create from a refused one', async () => {
  const template = parseTemplate('{"image":"image"}');
  if (!template.ok) throw new Error(template.error);
  const driver = createLxdDriver({
    project: 'p',
    canStart: () => true,
    exec: () => Promise.resolve({ exitCode: 1, signal: null, stdout: '', stderr: 'lost' }),
  });
  const uncertain = await launchTemplate(driver, template.value, 'pod');
  expect(uncertain.steps).toMatchObject([
    { kind: 'create', status: 'failed', outcome: 'indeterminate', providerDiagnostic: 'lost' },
  ]);
  const cancelled = await launchTemplate(driver, template.value, 'pod', {
    create: { signal: AbortSignal.abort() },
  });
  expect(cancelled.steps).toMatchObject([
    { kind: 'create', status: 'failed', outcome: 'not-applied' },
  ]);
});

it('forwards creation options to the explicit capability', async () => {
  const createWithOptions = vi.fn(() => Promise.reject(new Error('creation uncertain')));
  const driver = {
    create: vi.fn(),
    createWithOptions,
    start: vi.fn(),
    addDiskDevice: vi.fn(),
    setEnvironment: vi.fn(),
    apply: vi.fn(),
    exec: vi.fn(),
  };
  const template = parseTemplate('{"image":"image"}');
  if (!template.ok) throw new Error(template.error);
  const create = { config: { 'user.marker': 'value' } };
  const result = await launchTemplate(driver, template.value, 'pod', { create });
  expect(createWithOptions).toHaveBeenCalledWith('image', 'pod', create);
  expect(result.steps).toMatchObject([
    { kind: 'create', status: 'failed', error: 'Creation with options failed' },
  ]);
  expect(driver.create).not.toHaveBeenCalled();
});

it('keeps config out of structural driver errors', async () => {
  const template = parseTemplate('{"image":"image"}');
  if (!template.ok) throw new Error(template.error);
  const driver = {
    create: vi.fn(),
    createWithOptions: () => Promise.reject(new Error('secret')),
    start: vi.fn(),
    addDiskDevice: vi.fn(),
    setEnvironment: vi.fn(),
    apply: vi.fn(),
    exec: vi.fn(),
  };
  const result = await launchTemplate(driver, template.value, 'pod', {
    create: { config: { 'user.key': 'secret' } },
  });
  expect(result.steps[0]).toMatchObject({
    error: 'Creation with options failed',
    providerDiagnostic: 'secret',
  });
});

it('keeps config private when options change while creation is pending', async () => {
  const template = parseTemplate('{"image":"image"}');
  if (!template.ok) throw new Error(template.error);
  let reject!: (error: Error) => void;
  const driver = {
    create: vi.fn(),
    start: vi.fn(),
    addDiskDevice: vi.fn(),
    setEnvironment: vi.fn(),
    apply: vi.fn(),
    exec: vi.fn(),
    createWithOptions: () =>
      new Promise<void>((_resolve, fail) => {
        reject = fail;
      }),
  };
  const options: { create?: { config: Record<string, string> } } = {
    create: { config: { 'user.key': 'secret' } },
  };
  const pending = launchTemplate(driver, template.value, 'pod', options);
  delete options.create;
  reject(new Error('secret'));
  expect((await pending).steps[0]).toMatchObject({
    error: 'Creation with options failed',
    providerDiagnostic: 'secret',
  });
});

it('sends template config in the first LXD request and stops after a lost reply', async () => {
  const calls: ExecRequest[] = [];
  let committed: unknown;
  let fences = 0;
  const lxd = createLxdDriver({
    project: 'scope',
    canStart: () => {
      fences++;
      return true;
    },
    exec: (request) => {
      calls.push(request);
      committed = JSON.parse(String(request.stdin));
      return Promise.reject(new Error('lost'));
    },
  });
  const driver = { ...lxd, create: (image: string, name: string) => lxd.create(image, name) };
  const template = parseTemplate('{"image":"image"}');
  if (!template.ok) throw new Error(template.error);
  const result = await launchTemplate(driver, template.value, 'pod', {
    create: { config: { 'user.marker': 'value' } },
  });
  expect(calls).toHaveLength(1);
  expect(committed).toEqual({ config: { 'user.marker': 'value' } });
  expect(calls[0]?.args).toContain('init');
  expect(fences).toBe(0);
  expect(result.steps).toMatchObject([{ kind: 'create', status: 'failed' }]);
});

it('continues after a hook exits with the interrupt status', async () => {
  const invoke = templateExec((argv) =>
    Promise.resolve({
      exitCode: argv[0] === 'interrupt' ? 130 : 0,
      signal: null,
      stdout: '',
      stderr: '',
    }),
  );
  const driver = {
    create: async () => {},
    start: async () => {},
    addDiskDevice: async () => {},
    setEnvironment: async () => {},
    getConfiguredEnvironment: () => Promise.resolve({}),
    apply: () => Promise.reject(new Error('unexpected')),
    exec: invoke,
    execTerminal: invoke,
  };
  const parsed = parseTemplate(
    '{"image":"image","onCreateCommand":["interrupt"],"updateContentCommand":["next"]}',
  );
  if (!parsed.ok) throw new Error(parsed.error);
  const result = await launchTemplate(driver, parsed.value, 'pod');
  expect(result.steps.filter((step) => step.kind === 'hook')).toMatchObject([
    { hook: 'onCreateCommand', exitCode: 130 },
    { hook: 'updateContentCommand', exitCode: 0 },
  ]);
});

it('stops when a hook has no observed exit after SIGINT', async () => {
  const invoke = templateExec((argv) =>
    Promise.resolve(
      argv[0] === 'interrupt'
        ? { exitCode: null, signal: 'SIGINT' as const, stdout: '', stderr: '' }
        : { exitCode: 0, signal: null, stdout: '', stderr: '' },
    ),
  );
  const driver = {
    create: async () => {},
    start: async () => {},
    addDiskDevice: async () => {},
    setEnvironment: async () => {},
    getConfiguredEnvironment: () => Promise.resolve({}),
    apply: () => Promise.reject(new Error('unexpected')),
    exec: invoke,
    execTerminal: invoke,
  };
  const parsed = parseTemplate(
    '{"image":"image","onCreateCommand":["interrupt"],"postStartCommand":["next"]}',
  );
  if (!parsed.ok) throw new Error(parsed.error);
  const result = await launchTemplate(driver, parsed.value, 'pod');
  expect(result.steps.filter((step) => step.kind === 'hook')).toMatchObject([
    { hook: 'onCreateCommand', outcome: 'indeterminate' },
  ]);
});

it('does not expose a failed shared environment read or send a hook', async () => {
  const execTerminal = vi.fn();
  const driver = {
    create: async () => {},
    start: async () => {},
    addDiskDevice: async () => {},
    setEnvironment: async () => {},
    getConfiguredEnvironment: () => Promise.resolve({}),
    apply: vi.fn(),
    execTerminal,
    exec: () =>
      Promise.resolve({
        exitCode: 1,
        signal: null,
        stdout: '',
        stderr: 'secret-environment-sentinel',
      }),
  };
  const template = parseTemplate('{"image":"image","onCreateCommand":"true"}');
  if (!template.ok) throw new Error(template.error);
  const result = await launchTemplate(driver, template.value, 'pod');
  expect(result.steps.at(-1)).toMatchObject({
    kind: 'user',
    status: 'failed',
    outcome: 'not-applied',
  });
  expect(JSON.stringify(result)).not.toContain('secret-environment-sentinel');
  expect(execTerminal).not.toHaveBeenCalled();
});

it('reports a library-established missing account home without guest text', async () => {
  const base = templateExec(() =>
    Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' }),
  );
  const execTerminal = vi.fn();
  const driver = {
    create: async () => {},
    start: async () => {},
    addDiskDevice: async () => {},
    setEnvironment: async () => {},
    getConfiguredEnvironment: () => Promise.resolve({}),
    apply: vi.fn(),
    execTerminal,
    exec: (name: string, argv: readonly string[]) => {
      if (argv.includes('/usr/bin/test') && argv.includes('/root'))
        return Promise.resolve({
          exitCode: 1,
          signal: null,
          stdout: '',
          stderr: 'untrusted-sentinel',
        });
      if (argv.includes('/usr/bin/setpriv') && argv.at(-1) === '/bin/true')
        return Promise.resolve({
          exitCode: 1,
          signal: null,
          stdout: '',
          stderr: 'untrusted-sentinel',
        });
      return base(name, argv);
    },
  };
  const template = parseTemplate('{"image":"image","onCreateCommand":"true"}');
  if (!template.ok) throw new Error(template.error);
  const result = await launchTemplate(driver, template.value, 'pod');
  expect(result.steps.at(-1)).toMatchObject({
    kind: 'user',
    outcome: 'not-applied',
    providerDiagnostic: 'Guest account home is unavailable: /root',
  });
  expect(JSON.stringify(result)).not.toContain('untrusted-sentinel');
  expect(execTerminal).not.toHaveBeenCalled();
});

it('runs post-attach after post-start and reports its failure', async () => {
  const commands: string[] = [];
  const invoke = templateExec((argv) => {
    commands.push(argv[0] ?? '');
    return Promise.resolve({
      exitCode: argv[0] === 'attach' ? 7 : 0,
      signal: null,
      stdout: '',
      stderr: '',
    });
  });
  const driver = {
    create: async () => {},
    start: async () => {},
    addDiskDevice: async () => {},
    setEnvironment: async () => {},
    getConfiguredEnvironment: () => Promise.resolve({}),
    apply: () => Promise.reject(new Error('unexpected')),
    exec: invoke,
    execTerminal: invoke,
  };
  const template = parseTemplate(
    '{"image":"image","postStartCommand":["start"],"postAttachCommand":["attach"]}',
  );
  if (!template.ok) throw new Error(template.error);
  const result = await launchTemplate(driver, template.value, 'pod');
  expect(commands).toEqual(['start', 'attach']);
  expect(result.steps.at(-1)).toMatchObject({
    kind: 'hook',
    hook: 'postAttachCommand',
    exitCode: 7,
  });
});

it('stops later lifecycle stages when update content fails', async () => {
  const fake = new FakeLxd('scope');
  const driver = createLxdDriver({ exec: fake.exec, project: 'scope', canStart: () => true });
  const template = parseTemplate(
    '{"image":"image","updateContentCommand":"exit 7","postCreateCommand":"exit 9"}',
  );
  if (!template.ok) throw new Error(template.error);
  const result = await launchTemplate(driver, template.value, 'pod');
  expect(result.steps.filter((step) => step.kind === 'hook')).toMatchObject([
    { hook: 'updateContentCommand', exitCode: 7 },
  ]);
});

it('launches through the fake LXD and stops after a failing guest hook', async () => {
  const fake = new FakeLxd('scope');
  const driver = createLxdDriver({ exec: fake.exec, project: 'scope', canStart: () => true });
  const template = parseTemplate(
    JSON.stringify({
      image: 'images:alpine',
      containerEnv: { SAMPLE: 'value' },
      mounts: [{ type: 'bind', source: '/srv/data', target: '/data', readonly: true }],
      onCreateCommand: ['cat'],
      postCreateCommand: 'exit 7',
      postStartCommand: 'exit 9',
    }),
  );
  if (!template.ok) throw new Error(template.error);
  const result = await launchTemplate(driver, template.value, 'example');
  expect(result.steps.map((step) => step.kind)).toEqual([
    'create',
    'mount',
    'environment',
    'start',
    'user',
    'hook',
    'hook',
  ]);
  expect(result.steps.at(-1)).toMatchObject({ hook: 'postCreateCommand', exitCode: 7 });
  expect((await driver.get('example'))?.metadata['environment.SAMPLE']).toBe('value');
  expect(fake.templateDisks).toEqual([
    {
      name: 'example',
      device: 'template-mount-0',
      source: '/srv/data',
      path: '/data',
      readonly: 'true',
    },
  ]);
});

it('adds a disk with the requested paths and readonly flag', async () => {
  const calls: ExecRequest[] = [];
  const driver = createLxdDriver({
    project: 'scope',
    canStart: () => true,
    exec: (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    },
  });
  await driver.addDiskDevice('example', '42', {
    source: '/srv/data',
    target: '/data',
    readonly: true,
  });
  expect(calls[0]?.args).toEqual([
    'LXC_ALIASES=1',
    'lxc',
    '--project',
    'scope',
    'config',
    'device',
    'add',
    'example',
    '42',
    'disk',
    'source=/srv/data',
    'path=/data',
    'readonly=true',
  ]);
});

it('runs mounts, environment, settings and hooks in order', async () => {
  const events: string[] = [];
  const applied = parseApplyResult({
    memoryMax: { status: 'configured-only', reason: 'unobserved' },
  });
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
      events.push('env');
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
      templateExec((argv: readonly string[]) => {
        events.push(argv.join(' '));
        return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
      }),
    ),
  };
  const template = parseTemplate(
    JSON.stringify({
      image: 'images:alpine',
      containerEnv: { A: 'value' },
      mounts: [{ type: 'bind', source: '/srv/data', target: '/data', readonly: true }],
      customizations: {
        'container-pods': { settings: { memoryMax: { action: 'set', value: 4096 } } },
      },
      onCreateCommand: 'echo first',
      postCreateCommand: ['echo', 'second'],
      postStartCommand: { final: ['echo', 'third'] },
    }),
  );
  if (!template.ok) throw new Error(template.error);
  const result = await launchTemplate(driver, template.value, 'example');
  expect(events).toEqual([
    'create',
    'mount',
    'env',
    'apply',
    'start',
    '/bin/sh -c echo first',
    'echo second',
    'echo third',
  ]);
  expect(driver.setEnvironment).toHaveBeenCalledWith('example', { A: 'value' });
  expect(result.steps.filter((step) => step.kind === 'hook')[0]).toMatchObject({
    command: ['/bin/sh', '-c', 'echo first'],
  });
  expect(driver.addDiskDevice).toHaveBeenCalledWith('example', 'template-mount-0', {
    source: '/srv/data',
    target: '/data',
    readonly: true,
  });
  expect(result.applyResult).toBe(applied.value);
  expect(
    result.steps
      .filter((step) => step.kind === 'hook' && 'exitCode' in step)
      .map((step) => ('exitCode' in step ? step.exitCode : undefined)),
  ).toEqual([0, 0, 0]);
});

it('records a refused start without executing any later operation', async () => {
  const fake = new FakeLxd('scope');
  const driver = createLxdDriver({ exec: fake.exec, project: 'scope', canStart: () => false });
  const template = parseTemplate('{"image":"x","onCreateCommand":"echo no"}');
  if (!template.ok) throw new Error(template.error);
  const result = await launchTemplate(driver, template.value, 'example');
  expect(result.steps).toHaveLength(2);
  expect(result.steps[1]).toMatchObject({ kind: 'start', status: 'failed' });
  expect((await driver.get('example'))?.status).toBe('stopped');
});

it('stops on a nonzero hook without removing the instance', async () => {
  const driver = {
    create: vi.fn(() => Promise.resolve()),
    start: vi.fn(() => Promise.resolve()),
    addDiskDevice: vi.fn(() => Promise.resolve()),
    setEnvironment: vi.fn(() => Promise.resolve()),
    apply: vi.fn(),
    getConfiguredEnvironment: () => Promise.resolve({}),
    execTerminal(name: string, argv: readonly string[]) {
      return this.exec(name, argv);
    },
    exec: vi.fn(
      templateExec(() =>
        Promise.resolve({ exitCode: 7, signal: null, stdout: '', stderr: 'failed' }),
      ),
    ),
  };
  const template = parseTemplate(
    '{"image":"x","onCreateCommand":"exit 7","postStartCommand":"echo later"}',
  );
  if (!template.ok) throw new Error(template.error);
  const result = await launchTemplate(driver, template.value, 'example');
  expect(result.steps.filter((step) => step.kind === 'hook')).toHaveLength(1);
  expect(result.steps.at(-1)).toMatchObject({ kind: 'hook', exitCode: 7 });
});
