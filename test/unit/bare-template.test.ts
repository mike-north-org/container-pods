/** Bare planning classifies every devcontainer property and never selects a host path. */
import { expect, it } from 'vitest';
import { parseBareTemplate } from '../../src/bare/template.js';

const plan = (input: object) => {
  const result = parseBareTemplate(JSON.stringify(input));
  if (!result.ok) throw new Error(result.error);
  return result.value;
};

it.each<[string, unknown, 'honoured' | 'ignored' | 'refused']>([
  ['name', 'example', 'ignored'],
  ['$schema', 'schema', 'ignored'],
  ['shutdownAction', 'none', 'ignored'],
  ['portsAttributes', {}, 'ignored'],
  ['otherPortsAttributes', {}, 'ignored'],
  ['waitFor', 'postCreateCommand', 'ignored'],
  ['secrets', {}, 'ignored'],
  ['updateRemoteUserUID', true, 'ignored'],
  ['remoteUser', 'dev', 'honoured'],
  ['remoteEnv', { A: 'b' }, 'honoured'],
  ['userEnvProbe', 'none', 'honoured'],
  ['forwardPorts', [3000], 'honoured'],
  ['onCreateCommand', 'true', 'honoured'],
  ['updateContentCommand', 'true', 'honoured'],
  ['postCreateCommand', 'true', 'honoured'],
  ['postStartCommand', 'true', 'honoured'],
  ['postAttachCommand', 'true', 'honoured'],
  ['image', '/folder', 'refused'],
  ['build', {}, 'refused'],
  ['dockerFile', 'Dockerfile', 'refused'],
  ['context', '.', 'refused'],
  ['dockerComposeFile', 'compose.yaml', 'refused'],
  ['service', 'app', 'refused'],
  ['runServices', [], 'refused'],
  ['features', {}, 'refused'],
  ['overrideFeatureInstallOrder', [], 'refused'],
  ['containerEnv', { A: 'b' }, 'refused'],
  ['containerUser', 'dev', 'refused'],
  ['mounts', [], 'refused'],
  ['workspaceMount', 'source=/a,target=/b,type=bind', 'refused'],
  ['workspaceFolder', '/a', 'refused'],
  ['initializeCommand', 'true', 'refused'],
  ['appPort', 3000, 'refused'],
  ['runArgs', [], 'refused'],
  ['overrideCommand', true, 'refused'],
  ['init', true, 'refused'],
  ['privileged', false, 'refused'],
  ['capAdd', [], 'refused'],
  ['securityOpt', [], 'refused'],
  ['hostRequirements', {}, 'refused'],
  ['futureProperty', true, 'refused'],
])('classifies %s on a bare host', (key, value, classification) => {
  const result = parseBareTemplate(JSON.stringify({ [key]: value }));
  if (classification === 'refused') {
    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.error).toContain(`Unsupported template key: ${key} (`);
  } else {
    if (!result.ok) throw new Error(result.error);
    expect(result.value.ignoredKeys).toEqual(classification === 'ignored' ? [key] : []);
  }
});

it('keeps every honoured value in the plan', () => {
  expect(
    plan({
      remoteUser: 'dev',
      remoteEnv: { MODE: 'test' },
      userEnvProbe: 'loginShell',
      forwardPorts: [3000, 'localhost:3001'],
      onCreateCommand: ['./setup.sh', '--fast'],
      postCreateCommand: { a: 'one', b: ['two'] },
      customizations: {
        'container-pods': { settings: { nice: { action: 'set', value: 5 } } },
        vscode: {},
      },
    }),
  ).toEqual({
    remoteUser: 'dev',
    remoteEnv: { MODE: 'test' },
    userEnvProbe: 'loginShell',
    forwardPorts: [3000, 3001],
    hooks: {
      onCreateCommand: ['./setup.sh', '--fast'],
      postCreateCommand: { a: 'one', b: ['two'] },
    },
    settings: { nice: { action: 'set', value: 5 } },
    ignoredKeys: ['customizations.vscode'],
  });
});

it('leaves an omitted probe for the caller instead of assuming the devcontainer default', () => {
  expect(plan({ onCreateCommand: 'true' })).not.toHaveProperty('userEnvProbe');
});

it.each([
  [{ onCreateCommand: 'echo ${localWorkspaceFolder}' }, 'onCreateCommand (substitutions'],
  [{ remoteEnv: { A: '${localEnv:HOME}' } }, 'remoteEnv (substitutions'],
  [{ remoteEnv: { A: null } }, 'cannot unset'],
  [{ onCreateCommand: ['-x'] }, 'starts with a hyphen'],
  [{ userEnvProbe: 'other' }, 'Invalid userEnvProbe'],
  [{ forwardPorts: ['db:5432'] }, 'another host'],
  [{ forwardPorts: [80, 80] }, 'duplicate port'],
  [{ updateRemoteUserUID: 'yes' }, 'expected a boolean'],
  [{ customizations: { 'container-pods': { other: 1 } } }, 'unknown property'],
])('refuses %j', (input, message) => {
  const result = parseBareTemplate(JSON.stringify(input));
  expect(result.ok ? 'accepted' : result.error).toContain(message);
});
