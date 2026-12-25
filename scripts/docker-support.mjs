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
const keys = new Set();
// Follow alternatives, collections and map values, retaining named descendants.
function visit(node, path = '') {
  if (!node || typeof node !== 'object') return;
  if (node.$ref)
    visit(
      node.$ref
        .slice(2)
        .split('/')
        .reduce((obj, key) => obj[key], schema),
      path,
    );
  for (const group of ['oneOf', 'anyOf', 'allOf'])
    for (const branch of node[group] ?? []) visit(branch, path);
  for (const [key, child] of Object.entries(node.properties ?? {})) {
    const name = path ? path + '.' + key : key;
    keys.add(name);
    visit(child, name);
  }
  visit(node.items, path + '[]');
  for (const child of Object.values(node.patternProperties ?? {})) visit(child, path + '[]');
  visit(node.additionalProperties, path + '[]');
}
visit(schema);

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
support('image', { image }, {}, 'Local tagged reference or full image ID.');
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
  assert.deepEqual(
    JSON.parse(JSON.stringify(parseDockerTemplate(JSON.stringify(row.input)))),
    row.expected,
    row.key,
  );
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
assert.deepEqual([...keys], []);
const file = 'docs/docker-driver.md';
const guide = readFileSync(file, 'utf8');
const generated = await format(lines.join('\n'), { parser: 'markdown', singleQuote: true });
assert(guide.includes(marker));
if (process.argv[3] === '--write')
  writeFileSync(file, guide.slice(0, guide.indexOf(marker)) + generated);
else assert.equal(guide.slice(guide.indexOf(marker)), generated);
