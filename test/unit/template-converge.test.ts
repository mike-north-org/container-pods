/** Counterexamples for applying a plan to an unverified or changed guest. */
import { expect, it, vi } from 'vitest';
import {
  convergeTemplate,
  createLxdDriver,
  parseApplyResult,
  parseTemplate,
} from '../../src/index.js';
import type { ExecRequest, ExecResult } from '../../src/exec.js';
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
    extra: { type: 'disk', path: '/' },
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

/** Treat a parser failure as a broken fixture. */
function template(fields: Record<string, unknown> = {}) {
  const parsed = parseTemplate(JSON.stringify({ image: 'example:image', ...fields }));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
}

/** Keep fake observations distinct from supervisor dispatches and unexpected commands. */
function fixture(read: (index: number) => unknown = () => [instance], probeAvailable = true) {
  const calls: ExecRequest[] = [];
  const events: string[] = [];
  const writes: unknown[] = [];
  let reads = 0;
  const ok = (stdout = ''): ExecResult => ({ stdout, stderr: '', exitCode: 0, signal: null });
  const account = templateExec(() => Promise.reject(new Error('Unexpected lifecycle hook')));
  const driver = createLxdDriver({
    project: 'example',
    canStart: () => {
      throw new Error('Convergence must not start guests');
    },
    exec: async (request) => {
      calls.push(request);
      expect(request.command).toBe('env');
      expect(request.args?.slice(0, 4)).toEqual(['LXC_ALIASES=1', 'lxc', '--project', 'example']);
      if (request.args?.[4] === 'list') {
        events.push('observe');
        return ok(JSON.stringify(read(reads++)));
      }
      expect(request.args?.[4]).toBe('exec');
      expect(request.args?.[5]).toBe('--force-noninteractive');
      expect(request.args?.[7]).toBe('guest');
      const argv = request.args?.slice(8) ?? [];
      if (argv[0] !== 'python3') {
        events.push('account');
        return account('guest', argv);
      }
      const input: unknown = JSON.parse(Buffer.from(request.stdin ?? []).toString());
      if (JSON.stringify(input).includes('"probe":true')) {
        events.push('probe');
        return ok(probeAvailable ? 'container-pods-guest-update/1\n' : '');
      }
      writes.push(input);
      events.push('guest');
      return ok('["result",0,"completed",0,null]\n["done"]\n');
    },
  });
  const outcome = parseApplyResult({
    memoryMax: { status: 'configured-only', reason: 'observed config' },
    nice: { status: 'unsupported', reason: 'process setting' },
  });
  if (!outcome.ok) throw new Error(outcome.error);
  const apply = vi.spyOn(driver, 'apply').mockImplementation(() => {
    events.push('settings');
    return Promise.resolve(outcome.value);
  });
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
    blockers: [
      { kind: 'unverified', key: 'image' },
      { kind: 'unverified', key: 'containerEnv' },
      { kind: 'unverified', key: 'forwardPorts' },
    ],
  });
  expect(events).toEqual(['observe']);
  expect(apply).not.toHaveBeenCalled();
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
