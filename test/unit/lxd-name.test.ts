import { describe, expect, it } from 'vitest';
import { validateInstanceName, validateNewInstanceName } from '../../src/lxd/name.js';

describe('LXD instance names', () => {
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
