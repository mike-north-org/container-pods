import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { validateInstanceName, validateNewInstanceName } from '../../src/lxd/name.js';

describe('LXD instance names', () => {
  it('uses a creatable name in the live lifecycle fixture', () => {
    const source = readFileSync(new URL('../lxd/lxd-safety.test.ts', import.meta.url), 'utf8');
    expect(source).toContain('const legacyName = `ctp-legacy-${id}`;');
    expect(() => {
      validateNewInstanceName('ctp-legacy-0123456789');
    }).not.toThrow();
  });
  it.each(['ctr-1', 'node-a', 'A1'])('accepts %s', (name) => {
    expect(() => {
      validateNewInstanceName(name);
    }).not.toThrow();
  });

  it.each(['', '-force', 'remote:instance', 'a/b', 'a.b', 'a b', 'a\n', 'é', 'a-', 'a'.repeat(64)])(
    'rejects %j',
    (name) => {
      expect(() => {
        validateNewInstanceName(name);
      }).toThrow();
    },
  );
  it.each(['123', 'trailing-', 'a.b'])('accepts an existing name %s', (name) => {
    expect(() => {
      validateInstanceName(name);
    }).not.toThrow();
    expect(() => {
      validateNewInstanceName(name);
    }).toThrow();
  });
});
