/** Templates must not conceal supported or unsupported workspace effects. */
import { expect, it } from 'vitest';
import { parseTemplate } from '../../src/template.js';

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

it.each([
  'source=/a,target=/b',
  'source=/a,target=/b,type=volume',
  'source=/a,target=/b,type=bind,readonly=false',
])('rejects unsupported mount string %s', (mount) => {
  expect(parseTemplate(JSON.stringify({ image: 'image', mounts: [mount] })).ok).toBe(false);
});
