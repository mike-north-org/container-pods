/** Check every documented outcome against the public parser and cover all
 * top-level and build keys reachable through the pinned schema's alternatives.
 * @see https://github.com/devcontainers/spec/blob/c95ffeed1d059abfe9ffbe79762dc2fa4e7c2421/schemas/devContainer.base.schema.json
 */
import assert from 'node:assert/strict';
import process from 'node:process';
import { readFileSync } from 'node:fs';
import { parseDockerTemplate } from 'container-pods';

const schema = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const keys = new Set();
function visit(node, prefix = '') {
  if (node.$ref)
    visit(
      node.$ref
        .slice(2)
        .split('/')
        .reduce((obj, key) => obj[key], schema),
      prefix,
    );
  for (const group of ['oneOf', 'anyOf', 'allOf'])
    for (const branch of node[group] ?? []) visit(branch, prefix);
  for (const [key, child] of Object.entries(node.properties ?? {})) {
    keys.add(prefix + key);
    if (key === 'build') visit(child, 'build.');
  }
}
visit(schema);
const guide = readFileSync('docs/docker-driver.md', 'utf8');
const image = 'example:dev';
const active = {
  image,
  build: { dockerfile: 'Recipe', context: '.' },
  dockerFile: 'Recipe',
  context: '.',
  init: true,
  overrideCommand: true,
  updateRemoteUserUID: false,
  containerEnv: { A: 'a' },
  remoteEnv: { A: 'b' },
  remoteUser: 'dev',
  containerUser: 'dev',
  userEnvProbe: 'none',
  mounts: ['type=bind,source=/data,target=/mnt,bind-recursive=disabled'],
  customizations: {
    'container-pods': { settings: { memoryMax: { action: 'set', value: 67108864 } } },
  },
};
for (const line of guide.split('## Property coverage')[1].split('\n')) {
  if (!line.startsWith('| `')) continue;
  const [, field, status, reason] = line.split('|').map((s) => s.trim());
  const key = field.slice(1, -1);
  assert(keys.delete(key), key);
  const nested = key.startsWith('build.');
  const input = nested
    ? { build: { ...active.build, ...(status === 'Refused' ? { [key.slice(6)]: true } : {}) } }
    : key === 'context'
      ? { dockerFile: 'Recipe', context: '.' }
      : {
          ...(['build', 'dockerFile'].includes(key) ? {} : { image }),
          [key]: active[key] ?? 'true',
        };
  const result = parseDockerTemplate(JSON.stringify(input));
  if (status === 'Refused')
    assert.deepEqual(result, {
      ok: false,
      error: 'Unsupported template key: ' + key + ' (' + reason + ')',
    });
  else {
    assert(result.ok, JSON.stringify(result));
    assert(['Supported', 'Ignored'].includes(status));
    assert(
      result.value[status === 'Supported' ? 'honouredKeys' : 'ignoredKeys'].includes(
        nested ? 'build' : key,
      ),
      key,
    );
  }
}
assert.deepEqual([...keys], []);
