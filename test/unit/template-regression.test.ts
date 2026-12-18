/** Templates must not conceal supported or unsupported workspace effects. */
import { expect, it } from 'vitest';
import { parseTemplate } from '../../src/template.js';
import { createLxdDriver } from '../../src/lxd-driver.js';
import { launchTemplate } from '../../src/template.js';
import type { ExecRequest } from '../../src/exec.js';

it('preserves quoted comma paths in device arguments with mixed-case mount keys', async () => {
  const calls: ExecRequest[] = [];
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: (request) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    },
  });
  const parsed = parseTemplate(
    JSON.stringify({ image: 'image', mounts: ['"SRC=/srv/A,B",DST=/Guest,TyPe=BIND,RO=false'] }),
  );
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) return;
  await launchTemplate(driver, parsed.value, 'pod');
  const mount = calls.find((call) => call.args?.includes('disk'));
  expect(mount?.args).toContain('source=/srv/A,B');
  expect(mount?.args).toContain('path=/Guest');
  expect(mount?.args).toContain('readonly=false');
});

it('rejects an empty environment value before any driver command', async () => {
  let calls = 0;
  const driver = createLxdDriver({
    project: 'default',
    canStart: () => true,
    exec: () => {
      calls++;
      throw new Error('unexpected');
    },
  });
  expect(parseTemplate('{"image":"image","containerEnv":{"KEY":""}}').ok).toBe(false);
  await expect(driver.setEnvironment('pod', { KEY: '' })).rejects.toThrow();
  expect(calls).toBe(0);
});

it('parses CSV bind aliases and literal comma paths', () => {
  const parsed = parseTemplate(
    JSON.stringify({
      image: 'image',
      mounts: [
        '"src=/srv/a,b",dst=/data,type=bind,readonly=false',
        'source=/srv/c,destination=/other,type=bind,ro',
      ],
    }),
  );
  expect(parsed.ok).toBe(true);
  if (parsed.ok)
    expect(parsed.value.mounts).toEqual([
      { source: '/srv/a,b', target: '/data', readonly: false },
      { source: '/srv/c', target: '/other', readonly: true },
    ]);
});

it.each(['true', 'TRUE', 'True', 't', 'T', '1', 'false', 'FALSE', 'False', 'f', 'F', '0'])(
  'parses readonly boolean %s',
  (value) => {
    const parsed = parseTemplate(
      JSON.stringify({ image: 'image', mounts: [`source=/a,target=/b,type=bind,ro=${value}`] }),
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok)
      expect(parsed.value.mounts?.[0]?.readonly).toBe(
        ['true', 'TRUE', 'True', 't', 'T', '1'].includes(value),
      );
  },
);

it.each([
  'src=/a,source=/b,target=/c,type=bind',
  'source=/a,dst=/b,target=/c,type=bind',
  '"source=/a,target=/b,type=bind',
  'source=/a,target=/b,type=bind,ro=maybe',
])('rejects invalid mount CSV %s', (value) => {
  expect(parseTemplate(JSON.stringify({ image: 'image', mounts: [value] })).ok).toBe(false);
});

it.each([
  'workspaceMount',
  'workspaceFolder',
  'updateContentCommand',
  'initializeCommand',
  'runArgs',
  'containerUser',
  'remoteUser',
  'overrideCommand',
  'forwardPorts',
  'appPort',
  'privileged',
  'capAdd',
  'securityOpt',
  'init',
])('rejects workspace key %s', (key) => {
  const result = parseTemplate(JSON.stringify({ image: 'image', [key]: true }));
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.error).toContain(key);
});

it.each([
  'remoteEnv',
  'userEnvProbe',
  'waitFor',
  'overrideFeatureInstallOrder',
  'hostRequirements',
  'secrets',
])('rejects unsupported recognized key %s', (key) => {
  const result = parseTemplate(JSON.stringify({ image: 'image', [key]: {} }));
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.error).toContain(key);
});

it('accepts standard bind strings and objects, preserving readonly', () => {
  const result = parseTemplate(
    JSON.stringify({
      image: 'image',
      mounts: [
        'source=/srv/data,target=/data,type=bind,readonly',
        { type: 'bind', source: '/srv/other', target: '/other', readonly: false },
      ],
    }),
  );
  expect(result.ok).toBe(true);
  if (result.ok)
    expect(result.value.mounts).toEqual([
      { source: '/srv/data', target: '/data', readonly: true },
      { source: '/srv/other', target: '/other', readonly: false },
    ]);
});

it.each([
  { image: '${localEnv:IMAGE}' },
  { image: 'image', containerEnv: { KEY: '${localEnv:VALUE}' } },
  { image: 'image', mounts: ['source=${localWorkspaceFolder},target=/data,type=bind'] },
  { image: 'image', onCreateCommand: ['echo', '${containerEnv:KEY}'] },
  {
    image: 'image',
    customizations: {
      'container-pods': { settings: { extensions: { key: { action: 'set', value: '${x}' } } } },
    },
  },
])('rejects substitutions in supported values', (input) => {
  expect(parseTemplate(JSON.stringify(input)).ok).toBe(false);
});

it('leaves substitutions in unrelated customizations alone', () => {
  expect(
    parseTemplate(
      JSON.stringify({ image: 'image', customizations: { editor: { path: '${localEnv:HOME}' } } }),
    ).ok,
  ).toBe(true);
});

it.each(['source=/a,target=/b', 'source=/a,target=/b,type=volume'])(
  'rejects unsupported mount string %s',
  (mount) => {
    expect(parseTemplate(JSON.stringify({ image: 'image', mounts: [mount] })).ok).toBe(false);
  },
);
