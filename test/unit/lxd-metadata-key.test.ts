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
  it.each(['create', 'metadata'] as const)(
    'refuses a missing descriptor for %s',
    async (operation) => {
      const calls: ExecRequest[] = [];
      let enumerations = 0;
      const entries = new Proxy(
        { 'user.label': 'value' },
        {
          ownKeys() {
            enumerations++;
            return ['user.label'];
          },
          getOwnPropertyDescriptor() {
            return undefined;
          },
        },
      );
      const exec = (request: ExecRequest) => {
        calls.push(request);
        return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
      };
      const driver =
        mode === 'ambient'
          ? createLxdDriver({ connection: { kind: 'ambient-cli' }, canStart: () => true, exec })
          : createLxdDriver({ project: 'default', canStart: () => true, exec });
      const attempt =
        operation === 'create'
          ? driver.create('image', 'pod', { config: entries })
          : driver.setMetadata('pod', entries);
      await expect(attempt).rejects.toMatchObject({
        outcome: 'not-applied',
        cause: { message: 'Invalid LXD config' },
      });
      expect(enumerations).toBe(1);
      expect(calls).toEqual([]);
    },
  );
  it.each(['create', 'metadata'] as const)(
    'refuses every key from the first enumeration for %s',
    async (operation) => {
      const calls: ExecRequest[] = [];
      let enumerations = 0;
      const entries = new Proxy(
        { 'user.label': 'value', 'limits.cpu': '2' },
        {
          ownKeys() {
            enumerations++;
            return enumerations === 1 ? ['user.label', 'limits.cpu'] : ['user.label'];
          },
        },
      );
      const exec = (request: ExecRequest) => {
        calls.push(request);
        return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
      };
      const driver =
        mode === 'ambient'
          ? createLxdDriver({ connection: { kind: 'ambient-cli' }, canStart: () => true, exec })
          : createLxdDriver({ project: 'default', canStart: () => true, exec });
      const attempt =
        operation === 'create'
          ? driver.create('image', 'pod', { config: entries })
          : driver.setMetadata('pod', entries);
      await expect(attempt).rejects.toMatchObject({
        outcome: 'not-applied',
        cause: { message: 'Invalid LXD config' },
      });
      expect(enumerations).toBe(1);
      expect(calls).toEqual([]);
    },
  );
  it.each(['hidden', 'symbol'] as const)(
    'refuses %s properties in both operations',
    async (kind) => {
      const calls: ExecRequest[] = [];
      const entries: Record<string, string> = { 'user.label': 'value' };
      if (kind === 'hidden') Object.defineProperty(entries, 'user.hidden', { value: 'value' });
      else Object.defineProperty(entries, Symbol('metadata'), { value: 'value', enumerable: true });
      const exec = (request: ExecRequest) => {
        calls.push(request);
        return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
      };
      const driver =
        mode === 'ambient'
          ? createLxdDriver({ connection: { kind: 'ambient-cli' }, canStart: () => true, exec })
          : createLxdDriver({ project: 'default', canStart: () => true, exec });
      await expect(driver.create('image', 'pod', { config: entries })).rejects.toMatchObject({
        outcome: 'not-applied',
      });
      await expect(driver.setMetadata('pod', entries)).rejects.toMatchObject({
        outcome: 'not-applied',
      });
      expect(calls).toEqual([]);
    },
  );
  it.each(['deleting', 'throwing'] as const)(
    'refuses a %s getter without invoking it',
    async (kind) => {
      const calls: ExecRequest[] = [];
      let invoked = false;
      const entries: Record<string, string> = {};
      Object.defineProperty(entries, 'user.label', {
        enumerable: true,
        get() {
          invoked = true;
          if (kind === 'throwing') throw new Error('secret');
          delete entries['limits.cpu'];
          return 'value';
        },
      });
      entries['limits.cpu'] = '2';
      const exec = (request: ExecRequest) => {
        calls.push(request);
        return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
      };
      const driver =
        mode === 'ambient'
          ? createLxdDriver({ connection: { kind: 'ambient-cli' }, canStart: () => true, exec })
          : createLxdDriver({ project: 'default', canStart: () => true, exec });
      await expect(driver.setMetadata('pod', entries)).rejects.toMatchObject({
        outcome: 'not-applied',
        cause: { message: 'Invalid LXD config' },
      });
      expect(invoked).toBe(false);
      expect(calls).toEqual([]);
    },
  );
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
