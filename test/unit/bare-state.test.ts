import { describe, expect, it } from 'vitest';
import { parseBareState } from '../../src/bare/state.js';

describe('bare admission state', () => {
  it('accepts complete process identities and rejects malformed records', () => {
    const state = {
      status: 'stopped',
      metadata: {},
      processes: [{ pid: 123, pgid: 123, start: '456' }],
    };
    expect(parseBareState(JSON.stringify(state), 'linux').processes).toEqual(state.processes);
    for (const process of [
      { pid: 0, pgid: 1, start: '1' },
      { pid: 1, pgid: 1, start: '' },
    ]) {
      expect(() =>
        parseBareState(JSON.stringify({ ...state, processes: [process] }), 'linux'),
      ).toThrow();
    }
  });
  it('retains valid creation provenance and rejects malformed provenance', () => {
    expect(
      parseBareState('{"status":"stopped","metadata":{},"creationInstanceId":"origin"}', 'linux')
        .creationInstanceId,
    ).toBe('origin');
    expect(() =>
      parseBareState('{"status":"stopped","metadata":{},"creationInstanceId":42}', 'linux'),
    ).toThrow();
    expect(() =>
      parseBareState('{"status":"stopped","metadata":{},"creationInstanceId":""}', 'linux'),
    ).toThrow();
  });
  it('preserves an incarnation identity and leaves legacy states without one', () => {
    const id = 'e143a1e1-b69b-4a80-a575-70f62de318a1';
    expect(
      parseBareState(JSON.stringify({ status: 'stopped', metadata: {}, instanceId: id }), 'linux')
        .instanceId,
    ).toBe(id);
    expect(
      parseBareState('{"status":"stopped","metadata":{}}', 'linux').instanceId,
    ).toBeUndefined();
    expect(() =>
      parseBareState('{"status":"stopped","metadata":{},"instanceId":42}', 'linux'),
    ).toThrow();
  });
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
