/** Counterexamples for applying a plan to an unverified or changed guest. */
import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import {
  convergeTemplate,
  createLxdDriver,
  parseApplyResult,
  parseTemplate,
} from '../../src/index.js';
import type { ExecRequest, ExecResult } from '../../src/exec.js';
import { guestUpdateDriver } from '../../src/lxd/guest-update-driver.js';
import { FakeLxd } from '../support/fake-lxd.js';
import { MutationError } from '../../src/mutation-error.js';
import { templateExec } from '../support/template-exec.js';

const fingerprint = 'a'.repeat(64);
const instanceId = 'expected-instance';
const instance = {
  name: 'guest',
  project: 'example',
  type: 'container',
  status: 'Running',
  config: { 'volatile.uuid': instanceId, 'volatile.base_image': fingerprint },
  expanded_config: { 'environment.TEMPLATE_VALUE': 'configured' },
  expanded_devices: {
    'template-mount-0': { type: 'disk', source: '/srv/shared', path: '/data', readonly: 'true' },
    'template-port-12345': {
      type: 'proxy',
      listen: 'tcp:127.0.0.1:12345',
      connect: 'tcp:127.0.0.1:12345',
    },
    extra: { type: 'disk', path: '/', pool: 'pool' },
  },
};
const numeric = {
  kind: 'run',
  as: { uid: 0, gid: 0, supplementaryGroups: [] },
  argv: ['/bin/echo', 'explicit'],
  cwd: '/tmp',
  output: 'buffered',
} as const;
const templateRun = { ...numeric, as: 'template-user' } as const;
const options = {
  expectedInstanceId: instanceId,
  expectedImageFingerprint: fingerprint,
  steps: [numeric],
};
const settings = {
  'container-pods': {
    settings: { memoryMax: { action: 'set', value: 268435456 }, nice: { action: 'set', value: 1 } },
  },
};

/** Successful executor output, including optional NUL-delimited guest observations. */
const ok = (stdout = ''): ExecResult => ({ stdout, stderr: '', exitCode: 0, signal: null });

/** Treat a parser failure as a broken fixture. */
function template(fields: Record<string, unknown> = {}) {
  const parsed = parseTemplate(JSON.stringify({ image: 'example:image', ...fields }));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
}

/** Keep fake observations distinct from supervisor dispatches and unexpected commands. */
function fixture(
  read: (index: number) => unknown = () => [instance],
  probeAvailable = true,
  behavior: {
    readonly account?: (argv: readonly string[]) => ExecResult | undefined;
    readonly run?: (input: unknown) => ExecResult;
  } = {},
) {
  const calls: ExecRequest[] = [];
  const events: string[] = [];
  const writes: unknown[] = [];
  let reads = 0;
  let lastRows: unknown;
  let bracket = false;
  const account = templateExec(() => Promise.reject(new Error('Unexpected lifecycle hook')));
  const driver = createLxdDriver({
    project: 'example',
    canStart: () => {
      throw new Error('Convergence must not start guests');
    },
    exec: async (request) => {
      calls.push(request);
      expect(request.command).toBe('env');
      if (request.args?.[2] === 'remote') return ok('local\n');
      if (request.args?.[2] === 'query') {
        const rows = lastRows as { config?: Record<string, string> }[];
        bracket = !bracket;
        return ok(
          JSON.stringify({ config: { 'volatile.uuid': rows[0]?.config?.['volatile.uuid'] } }),
        );
      }
      expect(request.args?.slice(0, 4)).toEqual(['LXC_ALIASES=1', 'lxc', '--project', 'example']);
      if (request.args?.[4] === 'list') {
        expect(request.args.slice(8)).toEqual(['local:', '^guest$']);
        if (!bracket) {
          events.push('observe');
          lastRows = read(reads++);
        }
        return ok(JSON.stringify(lastRows));
      }
      expect(request.args?.[4]).toBe('exec');
      expect(request.args?.[5]).toBe('--force-noninteractive');
      expect(request.args?.[7]).toBe('local:guest');
      const argv = request.args?.slice(8) ?? [];
      if (argv[0] !== 'python3') {
        events.push('account');
        return behavior.account?.(argv) ?? account('guest', argv);
      }
      const input: unknown = JSON.parse(Buffer.from(request.stdin ?? []).toString());
      if (JSON.stringify(input).includes('"probe":true')) {
        events.push('probe');
        return ok(probeAvailable ? 'container-pods-guest-update/1\n' : '');
      }
      writes.push(input);
      events.push('guest');
      return behavior.run?.(input) ?? ok('["result",0,"completed",0,null]\n["done"]\n');
    },
  });
  const outcome = parseApplyResult({
    memoryMax: { status: 'configured-only', reason: 'observed config' },
    nice: { status: 'unsupported', reason: 'process setting' },
  });
  if (!outcome.ok) throw new Error(outcome.error);
  const apply = vi.fn<typeof driver.apply>().mockImplementation(() => {
    events.push('settings');
    return Promise.resolve(outcome.value);
  });
  const capability = guestUpdateDriver(driver);
  if (!capability) throw new Error('Missing guest update capability');
  const open = capability.open;
  vi.spyOn(capability, 'open').mockImplementation(async (name, signal) => ({
    ...(await open(name, signal)),
    apply: (request) => apply(name, request),
  }));
  return { driver, apply, calls, events, writes };
}

it.each([
  ['not-found', []],
  ['wrong-type', [{ ...instance, type: 'virtual-machine' }]],
  ['wrong-instance', [{ ...instance, config: { 'volatile.uuid': 'replacement' } }]],
  ['not-running', [{ ...instance, status: 'Frozen' }]],
  ['uncertain-observation', [instance, instance]],
  ['uncertain-observation', [{ ...instance, config: {} }]],
])('refuses %s before applying settings or executing guest commands', async (kind, rows) => {
  const { driver, apply, events } = fixture(() => rows);
  expect(
    await convergeTemplate(driver, template({ customizations: settings }), 'guest', options),
  ).toMatchObject({
    status: 'refused',
    blockers: [{ kind }],
  });
  expect(events).toEqual(['observe']);
  expect(apply).not.toHaveBeenCalled();
});

it('retains a completed shell phase when settings are refused', async () => {
  const { driver, apply, writes } = fixture();
  const failure = new MutationError('failed', 'provider refused settings');
  apply.mockRejectedValue(failure);
  const result = await convergeTemplate(
    driver,
    template({ remoteUser: 'root', userEnvProbe: 'loginShell', customizations: settings }),
    'guest',
    { ...options, steps: [templateRun] },
  );
  expect(result).toMatchObject({
    status: 'partial',
    shellProbe: { status: 'completed', dispatches: 1 },
    settingsFailure: {
      outcome: 'failed',
      message: 'Settings change failed',
      providerDiagnostic: failure.message,
      cause: failure,
    },
    steps: [{ status: 'skipped' }],
  });
  expect(writes).toEqual([]);
});

it('reports mixed launch drift before any settings or guest command', async () => {
  const { driver, apply, events } = fixture(() => [
    {
      ...instance,
      config: { ...instance.config, 'volatile.base_image': 'b'.repeat(64) },
      expanded_devices: {
        ...instance.expanded_devices,
        'template-port-12345': {
          ...instance.expanded_devices['template-port-12345'],
          bind: 'instance',
        },
      },
    },
  ]);
  const result = await convergeTemplate(
    driver,
    template({
      containerEnv: { TEMPLATE_VALUE: 'different' },
      mounts: [{ type: 'bind', source: '/srv/other', target: '/data', readonly: true }],
      forwardPorts: [12345],
      customizations: settings,
    }),
    'guest',
    options,
  );
  expect(result).toMatchObject({
    status: 'refused',
    blockers: [
      { kind: 'requires-recreate', key: 'image' },
      { kind: 'requires-offline-change', key: 'containerEnv' },
      { kind: 'requires-offline-change', key: 'mounts' },
      { kind: 'requires-offline-change', key: 'forwardPorts' },
    ],
  });
  expect(events).toEqual(['observe']);
  expect(apply).not.toHaveBeenCalled();
});

it('refuses environment drift while a valid template-user run and live setting are pending', async () => {
  const { driver, events, apply, writes } = fixture();
  const desired = {
    remoteUser: 'root',
    userEnvProbe: 'none',
    customizations: settings,
  };
  const drift = template({ ...desired, containerEnv: { TEMPLATE_VALUE: 'drift' } });
  expect(
    await convergeTemplate(driver, drift, 'guest', { ...options, steps: [templateRun] }),
  ).toMatchObject({
    status: 'refused',
    blockers: [{ key: 'containerEnv', kind: 'requires-offline-change' }],
  });
  expect(events).toEqual(['observe']);
  expect(apply).not.toHaveBeenCalled();
  expect(writes).toEqual([]);
});

it('distinguishes unavailable launch evidence from confirmed drift', async () => {
  const { driver, events, apply } = fixture(() => [
    {
      ...instance,
      config: { 'volatile.uuid': instanceId },
      expanded_config: null,
      expanded_devices: null,
    },
  ]);
  expect(
    await convergeTemplate(
      driver,
      template({ containerEnv: { A: 'a' }, forwardPorts: [12345], customizations: settings }),
      'guest',
      options,
    ),
  ).toMatchObject({
    status: 'refused',
    blockers: [{ kind: 'uncertain-observation' }],
  });
  expect(events).toEqual(['observe']);
  expect(apply).not.toHaveBeenCalled();
});

const mountA = { type: 'bind', source: '/srv/first', target: '/first' };
const mountB = { type: 'bind', source: '/srv/second', target: '/second' };

it.each([{ mounts: [mountB] }, { mounts: [mountB, mountA] }])(
  'matches retained mount targets independently of declaration position (%j)',
  async ({ mounts }) => {
    const { driver, events } = fixture(() => [
      {
        ...instance,
        expanded_devices: {
          root: { type: 'disk', path: '/', pool: 'pool' },
          'template-mount-0': { type: 'disk', source: mountA.source, path: mountA.target },
          'template-mount-1': { type: 'disk', source: mountB.source, path: mountB.target },
        },
      },
    ]);
    expect(await convergeTemplate(driver, template({ mounts }), 'guest', options)).toMatchObject({
      status: 'completed',
      configuredKeys: ['mounts'],
    });
    expect(events).toEqual(['observe', 'probe', 'observe', 'guest']);
  },
);

it('refuses ambiguous effective disk targets even when the launch-named device matches', async () => {
  const { driver, events } = fixture(() => [
    {
      ...instance,
      expanded_devices: {
        ...instance.expanded_devices,
        inherited: { type: 'disk', source: '/srv/other', path: '/data' },
      },
    },
  ]);
  expect(
    await convergeTemplate(
      driver,
      template({
        mounts: [{ type: 'bind', source: '/srv/shared', target: '/data', readonly: true }],
      }),
      'guest',
      options,
    ),
  ).toMatchObject({
    status: 'refused',
    blockers: [{ kind: 'unverified', key: 'mounts' }],
  });
  expect(events).toEqual(['observe']);
});

it.each([false, true])(
  'refuses an unreadable disk target with another matching disk present (%s)',
  async (hasMatchingDisk) => {
    const { driver, writes } = fixture(() => [
      {
        ...instance,
        expanded_devices: {
          root: { type: 'disk', path: '/', pool: 'pool' },
          'template-mount-0': { ...instance.expanded_devices['template-mount-0'], path: null },
          ...(hasMatchingDisk ? { inherited: instance.expanded_devices['template-mount-0'] } : {}),
        },
      },
    ]);
    expect(
      await convergeTemplate(
        driver,
        template({
          mounts: [{ type: 'bind', source: '/srv/shared', target: '/data', readonly: true }],
        }),
        'guest',
        {
          ...options,
          steps: [
            {
              kind: 'install-file',
              path: '/data/marker',
              bytes: Buffer.from('verified'),
              mode: 0o600,
              uid: 0,
              gid: 0,
            },
          ],
        },
      ),
    ).toMatchObject({
      status: 'refused',
      blockers: [{ kind: 'unverified', key: 'mounts' }],
    });
    expect(writes).toEqual([]);
  },
);

it.each([
  { device: 'template-mount-0', key: 'mounts', config: { readonly: 'yes' }, matches: true },
  { device: 'template-mount-0', key: 'mounts', config: { readonly: 'no' }, matches: false },
  { device: 'template-mount-0', key: 'mounts', config: { readonly: 'unknown' }, matches: false },
  { device: 'template-mount-0', key: 'mounts', config: { readonly: '' }, matches: false },
  { device: 'template-mount-0', key: 'mounts', config: { required: 'true' }, matches: true },
  { device: 'template-mount-0', key: 'mounts', config: { required: 'false' }, matches: false },
  { device: 'template-mount-0', key: 'mounts', config: { required: '' }, matches: true },
  { device: 'template-mount-0', key: 'mounts', config: { recursive: 'false' }, matches: true },
  { device: 'template-mount-0', key: 'mounts', config: { recursive: 'true' }, matches: false },
  { device: 'template-mount-0', key: 'mounts', config: { shift: 'false' }, matches: true },
  { device: 'template-mount-0', key: 'mounts', config: { shift: 'true' }, matches: false },
  { device: 'template-mount-0', key: 'mounts', config: { propagation: 'private' }, matches: false },
  { device: 'template-mount-0', key: 'mounts', config: { propagation: 'shared' }, matches: false },
  { device: 'template-port-12345', key: 'forwardPorts', config: { bind: '' }, matches: true },
  {
    device: 'template-port-12345',
    key: 'forwardPorts',
    config: { bind: 'instance' },
    matches: false,
  },
  { device: 'template-port-12345', key: 'forwardPorts', config: { nat: '' }, matches: true },
  { device: 'template-port-12345', key: 'forwardPorts', config: { nat: 'off' }, matches: true },
  { device: 'template-port-12345', key: 'forwardPorts', config: { nat: 'on' }, matches: false },
  {
    device: 'template-port-12345',
    key: 'forwardPorts',
    config: { proxy_protocol: 'false' },
    matches: true,
  },
  {
    device: 'template-port-12345',
    key: 'forwardPorts',
    config: { proxy_protocol: 'true' },
    matches: false,
  },
  {
    device: 'template-port-12345',
    key: 'forwardPorts',
    config: { proxy_protocol: 'unknown' },
    matches: false,
  },
  {
    device: 'template-port-12345',
    key: 'forwardPorts',
    config: { 'security.uid': '0', 'security.gid': '0' },
    matches: true,
  },
  {
    device: 'template-port-12345',
    key: 'forwardPorts',
    config: { 'security.uid': '99' },
    matches: false,
  },
] as const)('compares device option encodings (%j)', async ({ device, key, config, matches }) => {
  const { driver, writes } = fixture(() => [
    {
      ...instance,
      expanded_devices: {
        ...instance.expanded_devices,
        [device]: { ...instance.expanded_devices[device], ...config },
      },
    },
  ]);
  const desired = template({
    mounts: [{ type: 'bind', source: '/srv/shared', target: '/data', readonly: true }],
    forwardPorts: [12345],
  });
  expect(await convergeTemplate(driver, desired, 'guest', options)).toMatchObject(
    matches
      ? { status: 'completed', configuredKeys: ['mounts', 'forwardPorts'] }
      : { status: 'refused', blockers: [{ kind: 'requires-offline-change', key }] },
  );
  expect(writes).toHaveLength(matches ? 1 : 0);
});

it('refuses conflicting observations of the recorded base image', async () => {
  const { driver, events } = fixture(() => [
    {
      ...instance,
      expanded_config: { ...instance.expanded_config, 'volatile.base_image': 'b'.repeat(64) },
    },
  ]);
  expect(await convergeTemplate(driver, template(), 'guest', options)).toMatchObject({
    status: 'refused',
    blockers: [{ key: 'image', kind: 'unverified' }],
  });
  expect(events).toEqual(['observe']);
});

it('validates parser ownership, the full plan, caller-supplied omissions and streaming before mutation', async () => {
  const { driver, apply, calls } = fixture();
  const parsed = template({ customizations: settings });
  await expect(convergeTemplate(driver, { ...parsed }, 'guest', options)).rejects.toThrow(
    TypeError,
  );
  await expect(
    convergeTemplate(driver, parsed, 'guest', { ...options, expectedImageFingerprint: 'alias' }),
  ).rejects.toThrow(TypeError);
  await expect(
    convergeTemplate(driver, parsed, 'guest', {
      ...options,
      steps: [numeric, { ...numeric, cwd: 'relative' }],
    }),
  ).rejects.toThrow(TypeError);
  await expect(
    convergeTemplate(driver, parsed, 'guest', { ...options, steps: [templateRun] }),
  ).rejects.toThrow(TypeError);
  expect(
    await convergeTemplate(driver, parsed, 'guest', {
      ...options,
      steps: [{ ...numeric, output: 'stream' }],
    }),
  ).toMatchObject({ status: 'refused', blockers: [{ kind: 'unsupported-capability' }] });
  expect(calls).toEqual([]);
  expect(apply).not.toHaveBeenCalled();
});

it('checks the supervisor and rechecks identity before applying settings', async () => {
  const missing = fixture(undefined, false);
  const replaced = fixture((index) => (index === 0 ? [instance] : []));
  const parsed = template({ customizations: settings });
  expect(await convergeTemplate(missing.driver, parsed, 'guest', options)).toMatchObject({
    status: 'refused',
    blockers: [{ kind: 'unsupported-capability' }],
  });
  expect(await convergeTemplate(replaced.driver, parsed, 'guest', options)).toMatchObject({
    status: 'refused',
    blockers: [{ kind: 'not-found' }],
  });
  for (const f of [missing, replaced]) {
    expect(f.events).toContain('probe');
    expect(f.apply).not.toHaveBeenCalled();
    expect(f.writes).toEqual([]);
  }
});

it('preserves acknowledged settings when another outcome stops the guest plan', async () => {
  const { driver, events, apply } = fixture();
  const parsed = template({ customizations: settings });
  const result = await convergeTemplate(driver, parsed, 'guest', options);
  expect(result).toMatchObject({
    status: 'partial',
    steps: [{ step: [0], status: 'skipped' }],
    applyResult: { memoryMax: { status: 'configured-only' }, nice: { status: 'unsupported' } },
  });
  expect(apply).toHaveBeenCalledWith('guest', parsed.settings);
  expect(events).toEqual(['observe', 'probe', 'observe', 'settings']);
});

it.each([
  ['not-applied', 'partial'],
  ['failed', 'partial'],
  ['indeterminate', 'indeterminate'],
] as const)('retains a %s settings failure as %s', async (outcome, status) => {
  const { driver, apply, writes } = fixture();
  const original = new Error('settings provider diagnostic');
  const failure = new MutationError(outcome, original.message, { cause: original });
  apply.mockRejectedValue(failure);
  const result = await convergeTemplate(
    driver,
    template({ customizations: settings }),
    'guest',
    options,
  );
  expect(result).toMatchObject({
    status,
    settingsFailure: {
      outcome,
      message: 'Settings change failed',
      providerDiagnostic: original.message,
      cause: failure,
    },
    steps: [{ status: 'skipped' }],
  });
  expect(writes).toEqual([]);
});

it.each([false, true])(
  'dispatches one conditional settings write before guest execution (lost reply: %s)',
  async (lost) => {
    const fake = new FakeLxd('example');
    const events: string[] = [];
    let defaultReads = 0;
    const driver = createLxdDriver({
      project: 'example',
      canStart: () => true,
      exec: async (request) => {
        if (request.args?.[3] === 'get-default') {
          defaultReads++;
          if (defaultReads > 1) throw new Error('Default remote changed during convergence');
        }
        if (request.args?.at(-1) === 'local:/1.0?project=example') events.push('verify-remote');
        if (request.command === 'curl' && request.args?.includes('PATCH')) {
          expect(request.args.some((arg) => arg.startsWith('If-Match: '))).toBe(true);
          events.push('patch');
          const applied = await fake.exec(request);
          expect(applied.exitCode).toBe(0);
          return lost ? { stdout: '', stderr: 'reply lost', exitCode: 1, signal: null } : applied;
        }
        if (request.args?.[4] === 'exec' && request.args[8] === 'python3') {
          const probe = typeof request.stdin === 'string';
          events.push(probe ? 'probe' : 'run');
          return {
            stdout: probe
              ? 'container-pods-guest-update/1\n'
              : '["result",0,"completed",0,null]\n["done"]\n',
            stderr: '',
            exitCode: 0,
            signal: null,
          };
        }
        return fake.exec(request);
      },
    });
    await driver.launch('image', 'guest');
    const seeded = await fake.exec({
      command: 'env',
      args: [
        'LXC_ALIASES=1',
        'lxc',
        '--project',
        'example',
        'config',
        'set',
        'guest',
        `volatile.base_image=${fingerprint}`,
      ],
    });
    expect(seeded.exitCode).toBe(0);
    const observed = await driver.requireInstance('guest');
    if (!observed.instanceId) throw new Error('Missing fixture ID');
    const memory = { memoryMax: { action: 'set', value: 268435456 }, nice: { action: 'leave' } };
    const parsed = template({ customizations: { 'container-pods': { settings: memory } } });
    const result = await convergeTemplate(driver, parsed, 'guest', {
      ...options,
      expectedInstanceId: observed.instanceId,
    });
    expect(result).toMatchObject(
      lost
        ? {
            status: 'indeterminate',
            steps: [{ step: [0], status: 'skipped' }],
            settingsFailure: {
              outcome: 'indeterminate',
              message: 'Settings change failed',
              providerDiagnostic: 'reply lost',
            },
          }
        : {
            status: 'completed',
            steps: [{ step: [0], status: 'completed' }],
            applyResult: { memoryMax: { status: 'enforced' } },
          },
    );
    expect(fake.memoryWrites).toBe(1);
    expect(defaultReads).toBe(1);
    expect((await driver.requireInstance('guest')).metadata['limits.memory']).toBe('268435456');
    expect(events).toEqual(
      lost ? ['probe', 'verify-remote', 'patch'] : ['probe', 'verify-remote', 'patch', 'run'],
    );
  },
);

it('retains the settings acknowledgement when the target changes before guest dispatch', async () => {
  const { driver, apply, events } = fixture((index) => (index < 2 ? [instance] : []));
  const outcome = parseApplyResult({ memoryMax: { status: 'enforced' } });
  if (!outcome.ok) throw new Error(outcome.error);
  apply.mockResolvedValue(outcome.value);
  const result = await convergeTemplate(
    driver,
    template({
      customizations: {
        'container-pods': { settings: { memoryMax: { action: 'set', value: 268435456 } } },
      },
    }),
    'guest',
    options,
  );
  expect(result).toMatchObject({
    status: 'partial',
    applyResult: outcome.value,
    steps: [{ step: [0], status: 'skipped', reason: 'Guest instance was not found' }],
  });
  expect(events).toEqual(['observe', 'probe', 'observe', 'observe']);
});

it('preserves a known settings result when another outcome is missing', async () => {
  const { driver, apply, writes } = fixture();
  const outcome = parseApplyResult({ memoryMax: { status: 'enforced' } });
  if (!outcome.ok) throw new Error(outcome.error);
  apply.mockResolvedValue(outcome.value);
  expect(
    await convergeTemplate(driver, template({ customizations: settings }), 'guest', options),
  ).toMatchObject({
    status: 'indeterminate',
    reason: 'Settings outcome is incomplete',
    applyResult: outcome.value,
    steps: [{ step: [0], status: 'skipped' }],
  });
  expect(writes).toEqual([]);
});

it.each(['missing', 'lock-busy'])(
  'keeps acknowledged settings and every large-batch outcome when the target is %s',
  async (failure) => {
    const { driver, apply, writes } = fixture(
      (index) => (failure === 'missing' && index >= 2 ? [] : [instance]),
      true,
      { run: () => ok('["lock","lock-busy"]\n["done"]\n') },
    );
    const applied = parseApplyResult({ memoryMax: { status: 'enforced' } });
    if (!applied.ok) throw new Error(applied.error);
    apply.mockResolvedValue(applied.value);
    const count = 200_000;
    const result = await convergeTemplate(
      driver,
      template({
        customizations: {
          'container-pods': { settings: { memoryMax: { action: 'set', value: 268435456 } } },
        },
      }),
      'guest',
      {
        ...options,
        steps: [
          {
            kind: 'locked',
            path: '/run/converge.lock',
            waitSeconds: 0,
            createMode: 0o600,
            steps: Array<typeof numeric>(count).fill(numeric),
          },
        ],
      },
    );
    if (result.status === 'refused') throw new Error('Lost the acknowledged setting');
    expect(result.status).toBe('partial');
    expect(result.applyResult).toEqual(applied.value);
    const dispatched = failure === 'lock-busy';
    const offset = dispatched ? 1 : 0;
    expect(writes).toHaveLength(offset);
    expect(result.steps).toHaveLength(count + offset);
    if (dispatched) expect(result.steps[0]).toMatchObject({ step: [0], status: 'lock-busy' });
    expect(result.steps[offset]).toMatchObject({ step: [0, 0], status: 'skipped' });
    expect(result.steps.at(-1)).toMatchObject({ step: [0, count - 1], status: 'skipped' });
  },
);

it('uses the caller probe only for an omitted declaration and forwards its signal', async () => {
  for (const explicit of [false, true]) {
    const { driver, calls } = fixture();
    const signal = new AbortController().signal;
    const parsed = template(explicit ? { userEnvProbe: 'none' } : {});
    expect(
      await convergeTemplate(driver, parsed, 'guest', {
        ...options,
        signal,
        steps: [templateRun],
        templateExecution: { userWhenOmitted: 'root', probeWhenOmitted: 'loginShell' },
      }),
    ).toMatchObject({ status: 'completed' });
    const shellProbes = calls.filter((call) => call.args?.includes('-lc'));
    expect(shellProbes).toHaveLength(explicit ? 0 : 1);
    for (const probe of shellProbes) expect(probe.signal).toBe(signal);
  }
});

it('passes the layered shell environment to a locked template-user child only', async () => {
  const { driver, writes } = fixture(
    () => [
      {
        ...instance,
        expanded_config: {
          'environment.CONFIG_ONLY': 'configured',
          'environment.PROBE_WINS': 'configured',
          'environment.TEMPLATE_WINS': 'configured',
          'environment.STEP_WINS': 'configured',
        },
      },
    ],
    true,
    {
      account: (argv) => {
        const marker = argv
          .at(-1)
          ?.match(/echo -n ([a-z0-9-]+); \/bin\/cat \/proc\/self\/environ; echo -n \1$/)?.[1];
        if (marker) {
          // Model startup deriving an export from an assignment passed to the shell.
          const assignment = argv.find((arg) => arg.startsWith('CONFIG_ONLY='));
          const configured = assignment?.slice('CONFIG_ONLY='.length) ?? '';
          return ok(
            `${marker}PROBE_ONLY=from-shell:${configured}\0PROBE_WINS=probe\0TEMPLATE_WINS=probe\0STEP_WINS=probe\0${marker}`,
          );
        }
      },
      run: () => ok('["result",0,"completed",0,null]\n["result",1,"completed",0,null]\n["done"]\n'),
    },
  );
  const desired = template({
    remoteUser: 'root',
    userEnvProbe: 'loginShell',
    remoteEnv: { TEMPLATE_WINS: 'template', STEP_WINS: 'template' },
  });
  const children = [
    { ...templateRun, env: { STEP_WINS: 'step' }, timeoutSeconds: 2, maxOutputBytes: 100 },
    { ...numeric, env: { NUMERIC: 'only' } },
  ];
  expect(
    await convergeTemplate(driver, desired, 'guest', {
      ...options,
      steps: [
        {
          kind: 'locked',
          path: '/run/converge.lock',
          waitSeconds: 0,
          createMode: 0o600,
          steps: children,
        },
      ],
    }),
  ).toMatchObject({
    status: 'completed',
    shellProbe: { status: 'completed', dispatches: 1 },
    steps: [
      { step: [0, 0], status: 'completed' },
      { step: [0, 1], status: 'completed' },
    ],
  });
  const expectedEnvironment: unknown = expect.objectContaining({
    CONFIG_ONLY: 'configured',
    PROBE_ONLY: 'from-shell:configured',
    PROBE_WINS: 'probe',
    TEMPLATE_WINS: 'template',
    STEP_WINS: 'step',
  });
  expect(writes).toEqual([
    expect.objectContaining({
      steps: [
        expect.objectContaining({
          as: { uid: 0, gid: 0, supplementaryGroups: [0] },
          replaceEnv: true,
          timeoutSeconds: 2,
          maxOutputBytes: 100,
          env: expectedEnvironment,
        }),
        {
          kind: 'run',
          argv: numeric.argv,
          cwd: numeric.cwd,
          as: numeric.as,
          env: { NUMERIC: 'only' },
        },
      ],
    }),
  ]);
});

it.each(['disconnect', 'cancel'])(
  'reports possible shell startup effects on %s',
  async (failure) => {
    const controller = new AbortController();
    let startupRan = false;
    const { driver, apply, writes } = fixture(undefined, true, {
      account: (argv) => {
        if (!argv.includes('-lc')) return;
        startupRan = true;
        if (failure === 'cancel') controller.abort();
        throw new Error('Shell response was lost');
      },
    });
    expect(
      await convergeTemplate(
        driver,
        template({ remoteUser: 'root', userEnvProbe: 'loginShell', customizations: settings }),
        'guest',
        { ...options, steps: [templateRun], signal: controller.signal },
      ),
    ).toMatchObject({
      status: 'indeterminate',
      shellProbe: { status: 'indeterminate', dispatches: 1 },
      steps: [{ step: [0], status: 'skipped' }],
    });
    expect(startupRan).toBe(true);
    expect(apply).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  },
);

it('retains completed shell startup evidence when settings stop the guest plan', async () => {
  const { driver, writes } = fixture();
  expect(
    await convergeTemplate(
      driver,
      template({ remoteUser: 'root', userEnvProbe: 'loginShell', customizations: settings }),
      'guest',
      { ...options, steps: [templateRun] },
    ),
  ).toMatchObject({
    status: 'partial',
    shellProbe: { status: 'completed', dispatches: 1 },
    applyResult: { nice: { status: 'unsupported' } },
    steps: [{ step: [0], status: 'skipped' }],
  });
  expect(writes).toEqual([]);
});

it.each(['credentials', 'first probe'] as const)(
  'checks exact identity before shell startup after %s',
  async (replacementAfter) => {
    const replacement = { ...instance, config: { ...instance.config, 'volatile.uuid': 'new-id' } };
    let replaced = false;
    const { driver, apply, calls, writes } = fixture(
      () => [replaced ? replacement : instance],
      true,
      {
        account: (argv) => {
          if (replacementAfter === 'credentials' && argv.at(-1) === '/bin/true') replaced = true;
          if (replacementAfter === 'first probe' && argv.at(-1)?.includes('/proc/self/environ')) {
            replaced = true;
            return ok(); // The unmarked output requires the printenv fallback.
          }
        },
      },
    );
    const result = await convergeTemplate(
      driver,
      template({ remoteUser: 'root', userEnvProbe: 'loginShell', customizations: settings }),
      'guest',
      { ...options, steps: [templateRun] },
    );
    expect(calls.filter((call) => call.args?.includes('-lc'))).toHaveLength(
      replacementAfter === 'credentials' ? 0 : 1,
    );
    expect(result).toMatchObject(
      replacementAfter === 'credentials'
        ? { status: 'refused', blockers: [{ kind: 'wrong-instance' }] }
        : {
            status: 'indeterminate',
            reason: 'Guest instance ID differs',
            shellProbe: { status: 'indeterminate', dispatches: 1 },
            steps: [{ step: [0], status: 'skipped', reason: 'Guest instance ID differs' }],
          },
    );
    expect(apply).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  },
);

it.each([false, true])(
  'reports a lost target after acknowledged shell startup (settings declared: %s)',
  async (withSettings) => {
    let disappeared = false;
    const { driver, apply, writes } = fixture(() => (disappeared ? [] : [instance]), true, {
      account: (argv) => {
        if (argv.includes('-lc')) disappeared = true;
      },
    });
    expect(
      await convergeTemplate(
        driver,
        template({
          remoteUser: 'root',
          userEnvProbe: 'loginShell',
          ...(withSettings ? { customizations: settings } : {}),
        }),
        'guest',
        { ...options, steps: [templateRun] },
      ),
    ).toMatchObject({
      status: 'partial',
      shellProbe: { status: 'completed', dispatches: 1 },
      steps: [{ step: [0], status: 'skipped', reason: 'Guest instance was not found' }],
    });
    expect(apply).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  },
);

it('verifies a template account with an absent home and passes its requested cwd to the supervisor', async () => {
  const { driver, calls, writes } = fixture(undefined, true, {
    account: (argv) => {
      if (argv.at(-1) === '/etc/passwd') return ok('worker:x:1234:1235::/nonexistent:/bin/sh\n');
      if (argv.at(-1) === '/etc/group') return ok('extra:x:1236:worker\n');
      if (argv.includes('--chdir=/nonexistent'))
        return { ...ok(), exitCode: 1, stderr: 'No such file or directory' };
    },
  });
  expect(
    await convergeTemplate(
      driver,
      template({ remoteUser: 'worker', userEnvProbe: 'none' }),
      'guest',
      { ...options, steps: [templateRun] },
    ),
  ).toMatchObject({ status: 'completed' });
  expect(calls.find((call) => call.args?.at(-1) === '/bin/true')?.args).toContain('--chdir=/');
  expect(writes).toMatchObject([
    { steps: [{ as: { uid: 1234, gid: 1235, supplementaryGroups: [1235, 1236] }, cwd: '/tmp' }] },
  ]);
});

it('uses one documented account snapshot across standalone and locked actions', async () => {
  let uid = 1000;
  let group = 2000;
  let passwdReads = 0;
  const { driver, writes } = fixture(undefined, true, {
    account: (argv) => {
      if (argv.at(-1) === '/etc/passwd') {
        passwdReads++;
        return ok(`worker:x:${String(uid)}:1001::/home/worker:/bin/sh\n`);
      }
      if (argv.at(-1) === '/etc/group') return ok(`extra:x:${String(group)}:worker\n`);
    },
    run: () => {
      // Model an earlier privileged phase changing the account database.
      if (writes.length === 1) {
        uid = 1002;
        group = 2002;
      }
      return ok('["result",0,"completed",0,null]\n["done"]\n');
    },
  });
  const desired = template({ remoteUser: 'worker', userEnvProbe: 'none' });
  expect(
    await convergeTemplate(driver, desired, 'guest', {
      ...options,
      steps: [
        { ...numeric, argv: ['/usr/sbin/usermod', '-u', '1002', '-G', '2002', 'worker'] },
        templateRun,
        {
          kind: 'locked',
          path: '/run/converge.lock',
          waitSeconds: 0,
          createMode: 0o600,
          steps: [templateRun],
        },
      ],
    }),
  ).toMatchObject({ status: 'completed' });
  expect(passwdReads).toBe(1);
  for (const wire of writes.slice(1)) {
    expect(wire).toMatchObject({
      steps: [{ as: { uid: 1000, gid: 1001, supplementaryGroups: [1001, 2000] } }],
    });
  }
  expect(
    await convergeTemplate(driver, desired, 'guest', { ...options, steps: [templateRun] }),
  ).toMatchObject({ status: 'completed' });
  expect(passwdReads).toBe(2);
  expect(writes.at(-1)).toMatchObject({
    steps: [{ as: { uid: 1002, gid: 1001, supplementaryGroups: [1001, 2002] } }],
  });
  const reference = readFileSync(new URL('../../docs/templates.md', import.meta.url), 'utf8');
  expect(/preflight snapshot[\s\S]{0,250}separate convergence calls/.test(reference)).toBe(true);
});

it('preserves the observed noninteractive environment and selects the account metadata', async () => {
  const { driver, writes } = fixture(undefined, true, {
    account: (argv) => {
      if (argv[1] === '-0')
        return ok(
          'PATH=/observed/bin\0LANG=C.UTF-8\0HOME=/root\0USER=root\0LOGNAME=root\0SHELL=/bin/bash\0',
        );
      if (argv.at(-1) === '/etc/passwd') return ok('worker:x:1234:1235::/home/worker:/bin/sh\n');
      if (argv.at(-1) === '/etc/group') return ok('worker:x:1235:\n');
    },
  });
  expect(
    await convergeTemplate(
      driver,
      template({ remoteUser: 'worker', userEnvProbe: 'none' }),
      'guest',
      { ...options, steps: [templateRun] },
    ),
  ).toMatchObject({ status: 'completed' });
  expect(writes).toEqual([
    {
      steps: [
        {
          kind: 'run',
          argv: templateRun.argv,
          cwd: templateRun.cwd,
          replaceEnv: true,
          as: { uid: 1234, gid: 1235, supplementaryGroups: [1235] },
          env: {
            PATH: '/observed/bin',
            LANG: 'C.UTF-8',
            HOME: '/home/worker',
            USER: 'worker',
            LOGNAME: 'worker',
            SHELL: '/bin/sh',
            TEMPLATE_VALUE: 'configured',
          },
        },
      ],
    },
  ]);
});

it('reports declared keys and resolves explicit template execution without replaying hooks', async () => {
  const { driver, events, writes } = fixture();
  const parsed = template({
    remoteUser: 'root',
    userEnvProbe: 'none',
    updateRemoteUserUID: false,
    remoteEnv: { VALUE: 'template', PATH: '/opt/bin' },
    mounts: [{ type: 'bind', source: '/srv/shared', target: '/data', readonly: true }],
    forwardPorts: [12345],
    containerEnv: { TEMPLATE_VALUE: 'configured' },
    onCreateCommand: 'exit 42',
    postStartCommand: 'exit 43',
    postAttachCommand: 'exit 44',
    name: 'example',
  });
  expect(
    await convergeTemplate(driver, parsed, 'guest', {
      ...options,
      steps: [{ ...templateRun, env: { VALUE: 'step' } }],
    }),
  ).toMatchObject({
    status: 'completed',
    configuredKeys: ['containerEnv', 'mounts', 'forwardPorts'],
    ignoredKeys: ['name', 'updateRemoteUserUID'],
    lifecycleOnly: ['onCreateCommand', 'postStartCommand', 'postAttachCommand'],
  });
  expect(writes).toMatchObject([
    {
      steps: [
        {
          argv: numeric.argv,
          cwd: '/tmp',
          replaceEnv: true,
          as: { uid: 0, gid: 0, supplementaryGroups: [0] },
          env: { PATH: '/opt/bin', VALUE: 'step', TEMPLATE_VALUE: 'configured' },
        },
      ],
    },
  ]);
  expect(events.filter((event) => event === 'guest')).toHaveLength(1);
});

it('preserves explicit step order without replaying JSONC lifecycle commands', async () => {
  const { driver, writes } = fixture();
  const parsed = parseTemplate(`{
    // Reverse property order must not reorder the lifecycle report.
    "image":"example:image", "postStartCommand":"never",
    "onCreateCommand":{"setup":["echo","never"]}, "name":"ignored",
  }`);
  if (!parsed.ok) throw new Error(parsed.error);
  const command = parsed.value.onCreateCommand;
  expect(command).toEqual({ setup: ['echo', 'never'] });
  expect(Object.isFrozen(command)).toBe(true);
  if (!command || typeof command !== 'object' || !('setup' in command))
    throw Error('Expected named setup');
  expect(Object.isFrozen(command.setup)).toBe(true);
  const second = { ...numeric, argv: ['/bin/echo', 'second'] };
  expect(
    await convergeTemplate(driver, parsed.value, 'guest', {
      ...options,
      steps: [numeric, second],
    }),
  ).toMatchObject({
    status: 'completed',
    ignoredKeys: ['name'],
    lifecycleOnly: ['onCreateCommand', 'postStartCommand'],
    steps: [
      { step: [0], status: 'completed' },
      { step: [1], status: 'completed' },
    ],
  });
  expect(writes).toMatchObject([
    { steps: [{ argv: numeric.argv }] },
    { steps: [{ argv: second.argv }] },
  ]);
});
