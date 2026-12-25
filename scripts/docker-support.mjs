/** Contract fixtures drive both the installed planner check and the guide.
 * @see https://containers.dev/implementors/json_reference/
 */
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { format } from 'prettier';
import { parseDockerTemplate } from 'container-pods';

const pin = 'c95ffeed1d059abfe9ffbe79762dc2fa4e7c2421';
const schema = JSON.parse(readFileSync(process.argv[2], 'utf8'));
// A reference inside a union must impose the same fixture as an inline type.
assert.deepEqual(
  obligations({
    definitions: { extra: { type: 'object' } },
    properties: { appPort: { anyOf: [{ $ref: '#/definitions/extra' }] } },
  }).required.get('appPort'),
  new Set(['object']),
);
const { keys, patterns, required } = obligations(schema);
function obligations(schema) {
  const keys = new Set();
  // Unknown schema keywords may conceal properties. Only skip scalar validation
  // and annotations whose values cannot introduce another schema.
  const known = new Set(
    '$schema description allowComments allowTrailingCommas definitions oneOf unevaluatedProperties type properties format additionalProperties deprecated deprecationMessage items patternProperties maximum minimum pattern markdownDescription defaultSnippets default enum enumDescriptions anyOf $ref examples required allOf'.split(
      ' ',
    ),
  );
  const required = new Map();
  const patterns = new Set();
  const referenced = new Set();
  function demand(path, kind) {
    if (!required.has(path)) required.set(path, new Set());
    required.get(path).add(kind);
  }
  // Follow alternatives, collections and map values, retaining named descendants.
  function visit(node, path = '', alternative = false) {
    if (node === undefined || typeof node === 'boolean') return;
    assert(node && typeof node === 'object' && !Array.isArray(node), path);
    for (const keyword of Object.keys(node))
      assert(known.has(keyword), path + ' unsupported schema keyword ' + keyword);
    assert(typeof node.unevaluatedProperties !== 'object');
    if (node.definitions) assert(node === schema, 'Nested definitions need explicit traversal');
    if (node.$ref) referenced.add(node.$ref.slice(14));
    if (node.$ref)
      assert(
        node.$ref.startsWith('#/definitions/') &&
          Object.hasOwn(schema.definitions, node.$ref.slice(14)),
      );
    for (const value of node.enum ?? []) demand(path, JSON.stringify(value));
    for (const type of [node.type ?? []].flat()) {
      if (type === 'boolean') {
        demand(path, 'true');
        demand(path, 'false');
      }
      if (
        Array.isArray(node.type) ||
        path.endsWith('[]') ||
        path.endsWith('{}') ||
        (alternative && path)
      )
        demand(path, type);
    }
    if (node.patternProperties) patterns.add(path);
    if (node.$ref)
      visit(
        node.$ref
          .slice(2)
          .split('/')
          .reduce((obj, key) => obj[key], schema),
        path,
        alternative,
      );
    for (const group of ['oneOf', 'anyOf', 'allOf'])
      for (const branch of node[group] ?? []) visit(branch, path, alternative || group !== 'allOf');
    for (const [key, child] of Object.entries(node.properties ?? {})) {
      const name = path ? path + '.' + key : key;
      keys.add(name);
      visit(child, name);
    }
    visit(node.items, path + '[]');
    for (const child of Object.values(node.patternProperties ?? {})) visit(child, path + '[]');
    visit(node.additionalProperties, path + '{}');
  }
  visit(schema);
  assert.deepEqual(referenced, new Set(Object.keys(schema.definitions)));
  return { keys, patterns, required };
}

const image = 'example:dev';
const defaults = {
  source: { kind: 'image', image },
  containerEnv: {},
  remoteEnv: {},
  userEnvProbe: 'loginInteractiveShell',
  updateRemoteUserUID: false,
  overrideCommand: true,
  init: false,
  mounts: [],
  hooks: {},
  honouredKeys: ['image'],
  ignoredKeys: [],
};
const rows = [];
function support(key, input, changes, detail) {
  rows.push({
    key,
    input,
    status: 'Supported',
    detail,
    expected: { ok: true, value: { ...defaults, honouredKeys: Object.keys(input), ...changes } },
  });
}
function field(key, value, detail, changes = { [key]: value }) {
  support(key, { image, [key]: value }, changes, detail);
}
support(
  'image',
  { image },
  {},
  'Local explicit tag, named digest or full image ID. Registry hosts may include a decimal port. No implicit latest or pull.',
);
const dockerfile = 'tree/sub/Recipe';
const paths =
  'Relative to config. Planning can accept leading .. but build refuses parent traversal before node access.';
for (const key of ['dockerFile', 'context', 'build', 'build.dockerfile', 'build.context']) {
  const modern = key.startsWith('build');
  const explicit = key.endsWith('context');
  const spec = { dockerfile, ...(explicit ? { context: 'tree' } : {}) };
  support(
    key,
    modern ? { build: spec } : { dockerFile: dockerfile, ...(explicit ? { context: 'tree' } : {}) },
    { source: { kind: 'build', dockerfile, context: explicit ? 'tree' : 'tree/sub' } },
    paths + ' Context defaults to the recipe directory and must contain it. Use one source form.',
  );
}
field('containerEnv', { MODE: 'dev' }, 'Portable names and literal strings.');
field('remoteEnv', { MODE: 'dev' }, 'Literal hook overlay after probing. No null unsets.');
field('containerUser', 'dev', 'Container account or UID with optional group.');
field('remoteUser', '1000', 'Hook account or UID, otherwise inherits container user.');
field('userEnvProbe', 'none', 'All four modes. Default loginInteractiveShell.');
field('updateRemoteUserUID', false, 'Only false. No UID synchronization.');
field('overrideCommand', true, 'Only true or omitted. Uses the idle command.');
field('init', true, 'True requests Engine init. False or omission disables it.');
field(
  'mounts',
  ['type=bind,source=/data,target=/mnt,bind-recursive=disabled,ro'],
  'Explicit bind strings only. Canonical absolute non-root paths, bind-recursive=disabled and optional readonly. Last identical target wins. No overlapping sources or nested targets.',
  { mounts: [{ source: '/data', target: '/mnt', readonly: true }] },
);
for (const key of [
  'onCreateCommand',
  'updateContentCommand',
  'postCreateCommand',
  'postStartCommand',
  'postAttachCommand',
])
  field(
    key,
    ['echo', key],
    'Stage in listed order. Shell string, argv or parallel named commands.',
    { hooks: { [key]: ['echo', key] } },
  );
const settings = { memoryMax: { action: 'set', value: 67108864 } };
field(
  'customizations',
  { 'container-pods': { settings } },
  'Only container-pods.settings. Other tools are ignored. Creation checks support separately.',
  { settings },
);
for (const [key, value] of Object.entries({
  name: 'dev',
  shutdownAction: 'stopContainer',
  portsAttributes: { 8080: { label: 'web' } },
  otherPortsAttributes: { protocol: 'http' },
  waitFor: 'postCreateCommand',
  secrets: { TOKEN: { description: 'token' } },
  $schema: 'https://example.org/schema.json',
}))
  rows.push({
    key,
    input: { image, [key]: value },
    status: 'Ignored',
    detail: 'Reported without effect.',
    expected: { ok: true, value: { ...defaults, ignoredKeys: [key] } },
  });

function deny(key, value, reason) {
  let input = { image, [key]: value };
  if (key.startsWith('build.')) input = { build: { dockerfile, [key.slice(6)]: value } };
  if (['dockerComposeFile', 'service', 'runServices'].includes(key)) {
    input = {
      dockerComposeFile: 'compose.yml',
      service: 'dev',
      workspaceFolder: '/workspace',
      [key]: value,
    };
    // The first enumerated unsupported property determines the error.
    input = { [key]: value, ...input };
  }
  const error = 'Unsupported template key: ' + key + ' (' + reason + ')';
  rows.push({ key, input, status: 'Refused', detail: error, expected: { ok: false, error } });
}
deny(
  'features',
  { 'ghcr.io/example/tool:1': {} },
  'Feature resolution and installation are unavailable',
);
deny('overrideFeatureInstallOrder', ['tool'], 'Feature installation is unavailable');
deny('dockerComposeFile', 'compose.yml', 'only a single container is supported');
deny('service', 'dev', 'Compose services are unavailable');
deny('runServices', ['dev'], 'Compose services are unavailable');
deny(
  'workspaceMount',
  'type=bind,source=/data,target=/workspace',
  'no local workspace is available',
);
deny('workspaceFolder', '/workspace', 'no local workspace is available');
deny('appPort', 8080, 'direct routing isolation cannot be verified');
deny('forwardPorts', [8080], 'port publishing cannot tunnel to guest loopback');
deny('initializeCommand', 'true', 'host execution is unavailable');
deny('privileged', true, 'privileged execution is unavailable');
deny('capAdd', ['SYS_PTRACE'], 'additional capabilities are unavailable');
deny('securityOpt', ['seccomp=unconfined'], 'security overrides are unavailable');
deny('runArgs', ['--init'], 'arbitrary runtime arguments are unavailable');
deny('hostRequirements', { cpus: 2 }, 'hardware admission is unavailable');
deny('additionalProperties', {}, 'unknown property');
deny('build.args', { MODE: 'dev' }, 'only dockerfile and context are supported');
deny('build.cacheFrom', ['example:dev'], 'only dockerfile and context are supported');
deny('build.options', ['--no-cache'], 'only dockerfile and context are supported');
deny('build.target', 'dev', 'only dockerfile and context are supported');
for (const prop of ['source', 'target', 'type']) {
  const error = 'Unsupported template key: mounts[0] (expected explicit bind strings)';
  rows.push({
    key: 'mounts[].' + prop,
    input: { image, mounts: [{ source: '/data', target: '/mnt', type: 'bind' }] },
    status: 'Refused',
    detail: error,
    expected: { ok: false, error },
  });
}

// Keep expected outcomes independent of schema discovery. A new enum member
// or input shape must require an explicit compatibility decision.
function fixtures(row) {
  const { key, input, expected } = row;
  const cases = [{ input, expected }];
  function add(value, changes = {}, reason) {
    const next = globalThis.structuredClone(input);
    if (key.startsWith('build.')) next.build[key.slice(6)] = value;
    else if (key === 'mounts[].type') next.mounts[0].type = value;
    else next[key] = value;
    cases.push({
      input: next,
      expected: reason
        ? { ok: false, error: 'Unsupported template key: ' + reason }
        : expected.ok
          ? { ok: true, value: { ...expected.value, ...changes } }
          : expected,
    });
  }
  if (key === 'image') {
    const tag = 'localhost:5000/example:dev';
    add(tag, { source: { kind: 'image', image: tag } });
  }
  if (key === 'init') add(false, { init: false });
  if (key === 'privileged') add(false);
  if (key === 'overrideCommand')
    add(false, {}, 'overrideCommand (only true guarantees the idle command)');
  if (key === 'updateRemoteUserUID')
    add(true, {}, 'updateRemoteUserUID (only false is supported without a local UID)');
  if (key === 'userEnvProbe')
    for (const mode of ['loginShell', 'interactiveShell', 'loginInteractiveShell'])
      add(mode, { userEnvProbe: mode });
  if (key.endsWith('Command') && key !== 'overrideCommand') {
    for (const command of ['echo hi', ['echo', 'hi'], { one: 'echo hi', two: ['echo', 'hi'] }])
      add(command, { hooks: { [key]: command } });
  }
  if (key === 'waitFor')
    for (const stage of [
      'initializeCommand',
      'onCreateCommand',
      'updateContentCommand',
      'postStartCommand',
    ])
      add(stage);
  if (key === 'shutdownAction') {
    add('none');
    cases.push({
      input: {
        shutdownAction: 'stopCompose',
        service: 'dev',
        dockerComposeFile: 'compose.yml',
        workspaceFolder: '/workspace',
      },
      expected: {
        ok: false,
        error: 'Unsupported template key: service (Compose services are unavailable)',
      },
    });
  }
  if (key === 'appPort') {
    add('8080:80');
    add([8080, '8081:81']);
  }
  if (key === 'forwardPorts') add(['web:80']);
  if (key === 'dockerComposeFile') add(['compose.yml']);
  if (key === 'build.cacheFrom') add(image);
  if (key === 'mounts[].type') add('volume');
  if (key === 'mounts')
    add([{ type: 'volume', target: '/mnt' }], {}, 'mounts[0] (expected explicit bind strings)');
  if (key === 'remoteEnv')
    add(
      { MODE: null },
      {},
      'remoteEnv.MODE (expected portable names and literal strings without unsets)',
    );
  if (key === 'hostRequirements')
    for (const gpu of [true, false, 'optional', { cores: 1 }]) add({ gpu });
  if (key === 'portsAttributes' || key === 'otherPortsAttributes') {
    for (const onAutoForward of [
      'notify',
      'openBrowser',
      'openPreview',
      'silent',
      'ignore',
      ...(key === 'portsAttributes' ? ['openBrowserOnce'] : []),
    ]) {
      const flag = onAutoForward === 'notify';
      const attrs = {
        onAutoForward,
        elevateIfNeeded: flag,
        requireLocalPort: flag,
        protocol: flag ? 'http' : 'https',
      };
      add(key === 'portsAttributes' ? { 8080: attrs } : attrs);
    }
  }
  return cases;
}
// Inspect only the property being exercised. Array items and dictionary
// entries have separate obligations even when a command accepts both.
function witness(path, value) {
  const kinds = required.get(path);
  kinds?.delete(JSON.stringify(value));
  kinds?.delete(
    value === null
      ? 'null'
      : Array.isArray(value)
        ? 'array'
        : Number.isInteger(value)
          ? 'integer'
          : typeof value,
  );
  if (Array.isArray(value)) for (const item of value) witness(path + '[]', item);
  else if (value && typeof value === 'object')
    for (const [name, child] of Object.entries(value)) {
      const named = path + '.' + name;
      if (keys.has(named) || required.has(named)) witness(named, child);
      else witness(path + (patterns.has(path) ? '[]' : '{}'), child);
    }
}

const marker = '## Property coverage';
const lines = [
  marker,
  '',
  'The [pinned schema](https://github.com/devcontainers/spec/blob/' +
    pin +
    '/schemas/devContainer.base.schema.json) defines the following properties. Refused rows show the exact planner error. Empty declarations follow the rules above. Unknown keys and substitutions in active values are refused.',
  '',
  '| Property | Outcome | Contract |',
  '| --- | --- | --- |',
];
for (const row of rows) {
  assert(keys.delete(row.key), row.key);
  for (const { input, expected } of fixtures(row)) {
    assert.deepEqual(
      JSON.parse(JSON.stringify(parseDockerTemplate(JSON.stringify(input)))),
      expected,
      row.key,
    );
    const key = row.key;
    const value = key.startsWith('build.')
      ? input.build[key.slice(6)]
      : key.startsWith('mounts[].')
        ? input.mounts[0][key.slice(9)]
        : input[key];
    witness(key, value);
  }
  const children = [...keys].filter(
    (k) => k.startsWith(row.key + '.') || k.startsWith(row.key + '[]'),
  );
  if (row.status !== 'Supported' && children.length) {
    row.detail +=
      ' Entire subtree: ' +
      children
        .sort()
        .map((k) => '`' + k + '`')
        .join(', ') +
      '.';
    for (const k of children) keys.delete(k);
  }
  lines.push('| `' + row.key + '` | ' + row.status + ' | ' + row.detail + ' |');
}
// This refusal is a subform of image, not a separate schema property.
const ambiguity =
  'Unsupported template key: image (Ambiguous Docker Hub namespace. Use a full image ID or an unambiguous named digest instead.)';
for (const namespace of ['acme.dev', 'localhost', 'host:5000']) {
  assert.deepEqual(
    parseDockerTemplate(JSON.stringify({ image: 'docker.io/' + namespace + '/tool:dev' })),
    { ok: false, error: ambiguity },
  );
}
lines.push(
  '| `image` (ambiguous Hub path) | Refused | First namespace contains a dot or colon or equals `localhost`. ' +
    ambiguity +
    ' |',
);
assert.deepEqual([...keys], []);
for (const [path, kinds] of required) assert.deepEqual([...kinds], [], path);
const file = 'docs/docker-driver.md';
const guide = readFileSync(file, 'utf8');
const generated = await format(lines.join('\n'), { parser: 'markdown', singleQuote: true });
assert(guide.includes(marker));
if (process.argv[3] === '--write')
  writeFileSync(file, guide.slice(0, guide.indexOf(marker)) + generated);
else assert.equal(guide.slice(guide.indexOf(marker)), generated);
