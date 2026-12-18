/** Launch reports ordered effects and stops after a failing hook. */
import { expect, it, vi } from 'vitest';
import { launchTemplate, parseTemplate } from '../../src/template.js';
import { parseApplyResult } from '../../src/settings.js';
import { createLxdDriver } from '../../src/lxd-driver.js';
import type { ExecRequest } from '../../src/exec.js';
import { FakeLxd } from '../support/fake-lxd.js';

it('launches through the fake LXD and stops after a failing guest hook', async () => {
  const fake = new FakeLxd('scope');
  const driver = createLxdDriver({ exec: fake.exec, project: 'scope', canStart: () => true });
  const template = parseTemplate(
    JSON.stringify({
      image: 'images:alpine',
      containerEnv: { SAMPLE: 'value' },
      mounts: [{ source: '/srv/data', target: '/data', readonly: true }],
      customizations: {
        'container-pods': { settings: { cpuWeight: { action: 'set', value: 100 } } },
      },
      onCreateCommand: ['cat'],
      postCreateCommand: 'exit 7',
      postStartCommand: 'exit 9',
    }),
  );
  if (!template.ok) throw new Error(template.error);
  const result = await launchTemplate(driver, template.value, 'example');
  expect(result.steps.map((step) => step.kind)).toEqual([
    'launch',
    'mount',
    'environment',
    'apply',
    'hook',
    'hook',
  ]);
  expect(result.steps.at(-1)).toMatchObject({ hook: 'postCreateCommand', exitCode: 7 });
  expect(result.applyResult?.cpuWeight?.status).toBe('unsupported');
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
  await driver.addDiskDevice('example', 'data', {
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
    'data',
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
    launch: vi.fn(() => {
      events.push('launch');
      return Promise.resolve();
    }),
    addDiskDevice: vi.fn(() => {
      events.push('mount');
      return Promise.resolve();
    }),
    setMetadata: vi.fn(() => {
      events.push('env');
      return Promise.resolve();
    }),
    apply: vi.fn(() => {
      events.push('apply');
      return Promise.resolve(applied.value);
    }),
    exec: vi.fn((_name: string, argv: readonly string[]) => {
      events.push(argv.join(' '));
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    }),
  };
  const template = parseTemplate(
    JSON.stringify({
      image: 'images:alpine',
      containerEnv: { A: 'value' },
      mounts: [{ source: '/srv/data', target: '/data', readonly: true }],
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
    'launch',
    'mount',
    'env',
    'apply',
    'sh -c echo first',
    'echo second',
    'echo third',
  ]);
  expect(driver.setMetadata).toHaveBeenCalledWith('example', { 'environment.A': 'value' });
  expect(driver.exec).toHaveBeenCalledWith('example', ['sh', '-c', 'echo first'], {
    env: { A: 'value' },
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
  expect(result.steps).toHaveLength(1);
  expect(result.steps[0]).toMatchObject({ kind: 'launch', status: 'failed' });
  expect(fake.writes).toBe(0);
});

it('stops on a nonzero hook without removing the instance', async () => {
  const driver = {
    launch: vi.fn(() => Promise.resolve()),
    addDiskDevice: vi.fn(() => Promise.resolve()),
    setMetadata: vi.fn(() => Promise.resolve()),
    apply: vi.fn(),
    exec: vi.fn(() => Promise.resolve({ exitCode: 7, signal: null, stdout: '', stderr: 'failed' })),
  };
  const template = parseTemplate(
    '{"image":"x","onCreateCommand":"exit 7","postStartCommand":"echo later"}',
  );
  if (!template.ok) throw new Error(template.error);
  const result = await launchTemplate(driver, template.value, 'example');
  expect(driver.exec).toHaveBeenCalledTimes(1);
  expect(result.steps.at(-1)).toMatchObject({ kind: 'hook', exitCode: 7 });
});
