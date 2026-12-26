import { describe, expect, it } from 'vitest';
import { isMetadataKey } from '../../src/lxd/creation-input.js';
import { createLxdDriver } from '../../src/lxd-driver.js';
import type { ExecRequest } from '../../src/exec.js';

describe('LXD metadata key namespace', () => {
  it.each([
    ['user.label', true],
    ['user.😀', true],
    ['user.', false],
    ['user.a=b', false],
    ['user.a\0', false],
    ['user.\ud800', false],
    ['user.\udc00', false],
    ['user', false],
    ['User.label', false],
    ['limits.cpu', false],
    ['', false],
  ])('classifies %j', (key, expected) => {
    expect(isMetadataKey(key)).toBe(expected);
  });
});

describe.each(['scoped', 'ambient'] as const)('%s metadata key contract', (mode) => {
  it('accepts a valid key in creation and metadata', async () => {
    const calls: ExecRequest[] = [];
    const exec = (request: ExecRequest) => {
      calls.push(request);
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
    };
    const driver =
      mode === 'ambient'
        ? createLxdDriver({ connection: { kind: 'ambient-cli' }, canStart: () => true, exec })
        : createLxdDriver({ project: 'default', canStart: () => true, exec });
    await driver.create('image', 'pod', { config: { 'user.label': 'value' } });
    await driver.setMetadata('pod', { 'user.label': 'value' });
    expect(calls).toHaveLength(2);
  });
  it.each(['user.', 'user.a=b', 'user.a\0', 'user.\ud800', 'user.\udc00', 'limits.cpu'])(
    'refuses %j in creation and metadata without dispatch',
    async (key) => {
      const calls: ExecRequest[] = [];
      const exec = (request: ExecRequest) => {
        calls.push(request);
        return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
      };
      const driver =
        mode === 'ambient'
          ? createLxdDriver({ connection: { kind: 'ambient-cli' }, canStart: () => true, exec })
          : createLxdDriver({ project: 'default', canStart: () => true, exec });
      const entries = { 'user.good': 'value', [key]: 'value' };
      await expect(driver.create('image', 'pod', { config: entries })).rejects.toMatchObject({
        outcome: 'not-applied',
      });
      expect(calls).toEqual([]);
      await expect(driver.setMetadata('pod', entries)).rejects.toMatchObject({
        outcome: 'not-applied',
      });
      expect(calls).toEqual([]);
    },
  );
});
