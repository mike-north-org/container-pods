/** Docker planning requires no executor, filesystem or node authority.
 * @see https://containers.dev/implementors/json_reference/
 * @see https://github.com/devcontainers/cli/blob/v0.93.0/src/spec-node/utils.ts
 * @see https://docs.docker.com/engine/storage/bind-mounts/#recursive-mounts
 */
import { expect, it } from 'vitest';
import { parseDockerTemplate, parseTemplate } from '../../src/index.js';
import { isDockerTemplate } from '../../src/docker/template.js';

const image = 'sha256:' + 'a'.repeat(64);
const bind = 'type=bind,source=/data,target=/mnt,bind-recursive=disabled';
const stages = [
  'onCreateCommand',
  'updateContentCommand',
  'postCreateCommand',
  'postStartCommand',
  'postAttachCommand',
];

function plan(fields: Record<string, unknown>) {
  const parsed = parseDockerTemplate(JSON.stringify(fields));
  if (!parsed.ok) throw Error(parsed.error);
  return parsed.value;
}

it('preserves each active effect, separates other tools and orders lifecycle stages', () => {
  const fields = {
    image,
    init: true,
    overrideCommand: true,
    updateRemoteUserUID: false,
    containerUser: 'dev:42',
    remoteUser: '1000',
    containerEnv: { X: '', Y: ' a\n' },
    remoteEnv: { Z: ' ' },
    userEnvProbe: 'none',
    mounts: [bind, bind.replace('/data', '/last') + ',ro'],
    postAttachCommand: 'attach',
    postStartCommand: 'start',
    postCreateCommand: { a: ['a=b', ''], b: 'b' },
    updateContentCommand: ['update'],
    onCreateCommand: 'create',
    customizations: {
      'container-pods': { settings: { nice: { action: 'set', value: 1 } } },
      vscode: {},
    },
  };
  const p = plan(fields);
  expect(p.honouredKeys).toEqual(Object.keys(fields));
  expect(p.ignoredKeys).toEqual(['customizations.vscode']);
  expect(p).toMatchObject({
    source: { image },
    init: true,
    overrideCommand: true,
    updateRemoteUserUID: false,
    containerUser: 'dev:42',
    remoteUser: '1000',
    containerEnv: fields.containerEnv,
    remoteEnv: fields.remoteEnv,
    userEnvProbe: 'none',
    mounts: [{ source: '/last', target: '/mnt', readonly: true }],
    settings: fields.customizations['container-pods'].settings,
  });
  expect(Object.keys(p.hooks)).toEqual(stages);
  for (const key of stages) expect(p.hooks).toHaveProperty(key, Reflect.get(fields, key));
  expect(isDockerTemplate(p)).toBe(true);
  expect(isDockerTemplate({ ...p })).toBe(false);
  const lxd = parseTemplate(JSON.stringify({ image }));
  expect(lxd.ok && isDockerTemplate(lxd.value)).toBe(false);
  for (const value of [
    p,
    p.source,
    p.hooks,
    p.hooks.postCreateCommand,
    p.containerEnv,
    p.settings,
    p.mounts,
    p.mounts[0],
    p.ignoredKeys,
    p.honouredKeys,
  ])
    expect(Object.isFrozen(value)).toBe(true);
});

it('accepts JSONC and derives only devcontainer defaults', () => {
  expect(parseDockerTemplate(`{/* config */"image":"${image}",}`)).toMatchObject({
    ok: true,
    value: {
      overrideCommand: true,
      userEnvProbe: 'loginInteractiveShell',
      honouredKeys: ['image'],
    },
  });
  expect(parseDockerTemplate('{"image":"a:b","image":"c:d"}')).toMatchObject({ ok: false });
  expect(
    plan({
      image,
      init: false,
      postStartCommand: [],
      postCreateCommand: ' ',
      onCreateCommand: {},
      customizations: { 'container-pods': {} },
      containerEnv: {},
      remoteEnv: {},
      mounts: [],
    }),
  ).toMatchObject({
    hooks: {},
    init: false,
    honouredKeys: ['image', 'init'],
    ignoredKeys: [
      'postStartCommand',
      'postCreateCommand',
      'onCreateCommand',
      'customizations',
      'containerEnv',
      'remoteEnv',
      'mounts',
    ],
  });
});
it.each(['interactiveShell', 'loginShell', 'loginInteractiveShell', 'none'])(
  'retains probe %s',
  (userEnvProbe) => {
    expect(plan({ image, userEnvProbe }).userEnvProbe).toBe(userEnvProbe);
  },
);

it.each([
  'name',
  'shutdownAction',
  'portsAttributes',
  'otherPortsAttributes',
  'waitFor',
  'secrets',
  '$schema',
])('reports ignored %s', (key) => {
  expect(plan({ image, [key]: '${unresolved}' })).toMatchObject({
    ignoredKeys: [key],
    honouredKeys: ['image'],
  });
});

it('normalizes both build spellings relative to the config directory', () => {
  const dockerfile = '.dev/Dockerfile';
  expect(plan({ build: { dockerfile } }).source).toEqual({
    kind: 'build',
    dockerfile,
    context: '.dev',
  });
  expect(plan({ dockerFile: dockerfile, context: '.' })).toMatchObject({
    source: { kind: 'build', dockerfile, context: '.' },
    honouredKeys: ['dockerFile', 'context'],
  });
  expect(plan({ build: { dockerfile, context: '.' } }).source).toEqual(
    plan({ dockerFile: dockerfile, context: '.' }).source,
  );
});

it.each([
  'features',
  'overrideFeatureInstallOrder',
  'dockerComposeFile',
  'service',
  'runServices',
  'workspaceMount',
  'workspaceFolder',
  'appPort',
  'forwardPorts',
  'initializeCommand',
  'privileged',
  'capAdd',
  'securityOpt',
  'runArgs',
  'hostRequirements',
  'unknown',
  'constructor',
  '__proto__',
])('refuses %s even alongside a valid image', (key) => {
  expect(parseDockerTemplate(JSON.stringify({ image, [key]: true }))).toMatchObject({
    ok: false,
    error: expect.stringContaining(key + ' (') as unknown,
  });
});

it.each(['args', 'options', 'target', 'cacheFrom', 'unknown'])('refuses build.%s', (key) => {
  expect(
    parseDockerTemplate(JSON.stringify({ build: { dockerfile: 'Dockerfile', [key]: [] } })),
  ).toMatchObject({ ok: false, error: expect.stringContaining('build.' + key) as unknown });
});

const invalid: [string, unknown][] = [
  ['image', 'bad image'],
  ['dockerFile', 'Dockerfile'],
  ['context', '.'],
  ['build', { dockerfile: 'Dockerfile' }],
  ['remoteEnv', { A: null }],
  ['containerEnv', { 'A=B': 'x' }],
  ['remoteEnv', { X: '\0' }],
  ['containerUser', 'root:'],
  ['remoteUser', '-x'],
  ['userEnvProbe', null],
  ['init', 1],
  ['overrideCommand', false],
  ['updateRemoteUserUID', true],
  ['customizations', { 'container-pods': { bad: true } }],
  ['customizations', { 'container-pods': { settings: { nice: 42 } } }],
  ['postStartCommand', { a: { b: 'c' } }],
  ['onCreateCommand', { a: ['echo', '${localEnv:X}'] }],
  ['postAttachCommand', ['\ud800']],
  ...[
    {},
    'type=volume,source=x,target=/a',
    bind.split(',bind-recursive')[0],
    bind + ',bind-propagation=shared',
    bind.replace('disabled', 'enabled'),
    bind.replace('/data', '/a/../b'),
    bind.replace('/mnt', 'relative'),
  ].map((mount): [string, unknown] => ['mounts', [mount]]),
  ['mounts', [bind, bind.replace('/data', '/two').replace('/mnt', '/mnt/sub')]],
  ['mounts', [bind, bind.replace('/data', '/data/sub').replace('/mnt', '/two')]],
];
it.each(invalid)('refuses unsupported %s form %j', (key, value) => {
  expect(parseDockerTemplate(JSON.stringify({ image, [key]: value }))).toMatchObject({
    ok: false,
    error: expect.stringContaining(key) as unknown,
  });
});
it.each([
  {},
  { build: {} },
  { build: { dockerfile: 'Dockerfile' }, context: '.' },
  { dockerFile: 'a', build: { dockerfile: 'b' } },
  { dockerFile: '../file', context: '.' },
  { dockerFile: '../../file', context: '..' },
  { dockerFile: 'https://host/file' },
  { dockerFile: '/etc/file' },
  { dockerFile: 'Dockerfile', context: 'git@host:repo' },
])('refuses ambiguous or nonlocal source %j', (fields) => {
  expect(parseDockerTemplate(JSON.stringify(fields)).ok).toBe(false);
});

it('allows the config directory inside an explicitly selected parent context', () => {
  expect(plan({ build: { dockerfile: './Dockerfile', context: '..' } }).source).toEqual({
    kind: 'build',
    dockerfile: 'Dockerfile',
    context: '..',
  });
});

it('keeps active values literal while ignoring substitutions in other tools', () => {
  expect(plan({ image, customizations: { vscode: { x: '${localEnv:X}' } } })).toMatchObject({
    honouredKeys: ['image'],
    ignoredKeys: ['customizations.vscode'],
  });
  expect(
    parseDockerTemplate(JSON.stringify({ image, postCreateCommand: { '${localEnv:X}': 'echo' } }))
      .ok,
  ).toBe(false);
});

it.each([
  [
    { remoteEnv: { GOOD: 'x', BAD: null } },
    'remoteEnv.BAD',
    'expected portable names and literal strings without unsets',
  ],
  [
    { customizations: { 'container-pods': { other: true } } },
    'customizations.container-pods.other',
    'unknown property',
  ],
  [{ mounts: [bind, {}] }, 'mounts[1]', 'expected explicit bind strings'],
  [
    { postCreateCommand: { setup: ['echo', 42] } },
    'postCreateCommand.setup[1]',
    'expected a string argument',
  ],
  [
    { postCreateCommand: { setup: ['echo', '${localEnv:X}'] } },
    'postCreateCommand.setup[1]',
    'substitutions require context not supplied by this library',
  ],
] as const)('identifies nested faults in %j', (fields, path, reason) => {
  expect(parseDockerTemplate(JSON.stringify({ image, ...fields }))).toEqual({
    ok: false,
    error: `Unsupported template key: ${path} (${reason})`,
  });
});
it('refuses unsupported declarations before validating active values', () => {
  expect(parseDockerTemplate('{"image":"bad image","forwardPorts":[]}')).toEqual({
    ok: false,
    error:
      'Unsupported template key: forwardPorts (port publishing cannot tunnel to guest loopback)',
  });
});

it('locates an invalid extension without losing the settings diagnostic', () => {
  const customizations = { 'container-pods': { settings: { extensions: { bad: null } } } };
  expect(parseDockerTemplate(JSON.stringify({ image, customizations }))).toEqual({
    ok: false,
    error:
      'Unsupported template key: customizations.container-pods.settings.extensions.bad (invalid extension bad)',
  });
});

it('identifies NUL in a named hook before command normalization', () => {
  const postCreateCommand = { setup: ['echo', 'a\0b'] };
  expect(parseDockerTemplate(JSON.stringify({ image, postCreateCommand }))).toEqual({
    ok: false,
    error:
      'Unsupported template key: postCreateCommand.setup[1] (expected Unicode text without NUL)',
  });
});

it('refuses array-index keys first in object key enumeration order', () => {
  expect(parseDockerTemplate('{"forwardPorts":[],"10":true,"2":true}')).toEqual({
    ok: false,
    error: 'Unsupported template key: 2 (unknown property)',
  });
});
