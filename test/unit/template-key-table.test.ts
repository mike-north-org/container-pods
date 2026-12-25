/** Classification of the documented top-level devcontainer properties.
 * @see https://containers.dev/implementors/json_reference/
 * @see https://containers.dev/implementors/spec/
 * @see https://github.com/devcontainers/cli/blob/main/src/spec-node/singleContainer.ts#L314-L320
 */
import { expect, it } from 'vitest';
import { parseTemplate } from '../../src/template.js';

// Top-level properties transcribed from the metadata reference, including legacy aliases.
const cases: readonly [string, unknown, 'honoured' | 'ignored' | 'refused'][] = [
  ['name', 'example', 'ignored'],
  ['forwardPorts', [3000], 'honoured'],
  ['portsAttributes', { '3000': { onAutoForward: 'ignore' } }, 'ignored'],
  ['otherPortsAttributes', { onAutoForward: 'ignore' }, 'ignored'],
  ['containerEnv', { A: 'b' }, 'honoured'],
  ['remoteEnv', { A: 'b' }, 'honoured'],
  ['remoteUser', 'dev', 'honoured'],
  ['containerUser', 'dev', 'refused'],
  ['updateRemoteUserUID', false, 'honoured'],
  ['userEnvProbe', 'none', 'honoured'],
  ['overrideCommand', false, 'refused'],
  ['shutdownAction', 'none', 'ignored'],
  ['init', true, 'refused'],
  ['privileged', true, 'refused'],
  ['capAdd', [], 'refused'],
  ['securityOpt', [], 'refused'],
  ['mounts', [], 'honoured'],
  ['features', {}, 'refused'],
  ['overrideFeatureInstallOrder', [], 'refused'],
  ['customizations', { 'container-pods': {} }, 'honoured'],
  ['image', 'image', 'honoured'],
  ['build', {}, 'refused'],
  ['dockerFile', 'Dockerfile', 'refused'],
  ['appPort', 3000, 'refused'],
  ['workspaceMount', 'source=/a,target=/b,type=bind', 'refused'],
  ['workspaceFolder', '/a', 'refused'],
  ['runArgs', [], 'refused'],
  ['dockerComposeFile', 'compose.yaml', 'refused'],
  ['service', 'app', 'refused'],
  ['runServices', [], 'refused'],
  ['initializeCommand', 'true', 'refused'],
  ['onCreateCommand', 'true', 'honoured'],
  ['updateContentCommand', 'true', 'honoured'],
  ['postCreateCommand', 'true', 'honoured'],
  ['postStartCommand', 'true', 'honoured'],
  ['postAttachCommand', 'true', 'honoured'],
  ['waitFor', 'postCreateCommand', 'ignored'],
  ['hostRequirements', {}, 'refused'],
  ['secrets', {}, 'ignored'],
  ['$schema', 'schema', 'ignored'],
];

it.each(cases)('classifies %s from the property reference', (key, value, classification) => {
  const result = parseTemplate(JSON.stringify({ image: 'image', [key]: value }));
  if (classification === 'refused') {
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain(key);
  } else {
    expect(result.ok).toBe(true);
    if (result.ok)
      expect(result.value.ignoredKeys.includes(key)).toBe(classification === 'ignored');
  }
});

it.each([
  ['{"image":"a","containerEnv":{"X":"1","X":"2"}}', 'Invalid containerEnv: duplicate key X'],
  ['{"build":{"dockerfile":"Dockerfile"}}', 'Unsupported template key: build (changes the image)'],
  [
    '{"image":"a","postStartCommand":["a=b"]}',
    'Invalid postStartCommand: argv[0] contains = and would be parsed as an environment assignment',
  ],
])('preserves LXD parser diagnostics for %s', (source, error) => {
  expect(parseTemplate(source)).toEqual({ ok: false, error });
});
