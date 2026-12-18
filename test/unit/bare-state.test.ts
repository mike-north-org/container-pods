import { describe, expect, it } from 'vitest';
import { parseBareState } from '../../src/bare/state.js';

describe('bare admission state', () => {
  it('reads a stopped state with settings and metadata', () => {
    expect(
      parseBareState('{"status":"stopped","metadata":{"user.label":"value"},"nice":5}', 'macos'),
    ).toEqual({ status: 'stopped', metadata: { 'user.label': 'value' }, nice: 5 });
  });

  it.each([
    '',
    '{}',
    '{"status":"other","metadata":{}}',
    '{"status":"running","metadata":[],"nice":0}',
    '{"status":"running","metadata":{},"nice":20}',
    '{"status":"running","metadata":{},"background":"yes"}',
    '{"status":"running","metadata":{},"unknownPriority":true}',
    '{"status":"running","metadata":{"label":7}}',
    '{"status":"running","metadata":{},"nice":1.5}',
  ])('rejects invalid state %j', (input) => {
    expect(() => parseBareState(input, 'macos')).toThrow();
  });

  it('rejects a macOS background setting when read by Linux', () => {
    const input = '{"status":"stopped","metadata":{},"background":true}';
    expect(() => parseBareState(input, 'linux')).toThrow();
    expect(parseBareState(input, 'macos').background).toBe(true);
  });
});
