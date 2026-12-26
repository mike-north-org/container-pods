import { describe, expect, it } from 'vitest';
import { isMetadataKey } from '../../src/lxd/creation-input.js';

describe('LXD metadata key namespace', () => {
  it.each([
    ['user.label', true],
    ['user.', true],
    ['user', false],
    ['User.label', false],
    ['limits.cpu', false],
    ['', false],
  ])('classifies %j', (key, expected) => {
    expect(isMetadataKey(key)).toBe(expected);
  });
});
