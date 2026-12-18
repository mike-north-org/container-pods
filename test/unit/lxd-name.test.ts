import { describe, expect, it } from 'vitest';
import { validateInstanceName } from '../../src/lxd/name.js';

describe('LXD instance names', () => {
  it.each(['ctr-1', 'node-a', 'A1'])('accepts %s', (name) => {
    expect(() => {
      validateInstanceName(name);
    }).not.toThrow();
  });

  it.each(['', '-force', 'remote:instance', 'a/b', 'a.b', 'a b', 'a\n', 'é', 'a-', 'a'.repeat(64)])(
    'rejects %j',
    (name) => {
      expect(() => {
        validateInstanceName(name);
      }).toThrow();
    },
  );
});
