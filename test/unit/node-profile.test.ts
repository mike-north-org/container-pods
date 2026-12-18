/** Node profiles describe only resources the caller explicitly requests. */
import { describe, expect, it } from 'vitest';
import { parseNodeProfile } from '../../src/node-profile.js';

describe('parseNodeProfile', () => {
  it('owns a detached, deeply frozen copy of the requested resources', () => {
    const input = {
      projects: [{ name: 'work', config: { 'features.images': 'true' } }],
      storagePools: [{ name: 'pool', driver: 'dir', config: { source: '/srv/pool' } }],
      networks: [{ name: 'net', type: 'bridge', config: { 'ipv4.address': 'none' } }],
      profiles: [{ name: 'dev', config: {}, devices: { root: { type: 'disk', path: '/' } } }],
    };
    const result = parseNodeProfile(input);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const project = input.projects[0];
    if (!project) throw new Error('Missing fixture project');
    project.config['features.images'] = 'false';
    expect(result.value.projects?.[0]?.config['features.images']).toBe('true');
    expect(Object.isFrozen(result.value)).toBe(true);
    expect(Object.isFrozen(result.value.profiles?.[0]?.devices.root)).toBe(true);
  });

  it('rejects unknown fields, malformed values, and duplicate names', () => {
    for (const input of [
      { extra: true },
      { projects: [{ name: 'work', config: {}, extra: true }] },
      { projects: [{ name: '../work', config: {} }] },
      { projects: [{ name: 'work', config: { x: 1 } }] },
      {
        projects: [
          { name: 'work', config: {} },
          { name: 'work', config: {} },
        ],
      },
      { profiles: [{ name: 'dev', config: {}, devices: { root: { type: 1 } } }] },
    ]) {
      expect(parseNodeProfile(input).ok).toBe(false);
    }
  });

  it('does not invoke accessors while parsing', () => {
    let read = false;
    const input = Object.defineProperty({}, 'projects', {
      enumerable: true,
      get() {
        read = true;
        return [];
      },
    });
    expect(parseNodeProfile(input).ok).toBe(false);
    expect(read).toBe(false);
  });

  it('rejects extra array properties and sparse arrays', () => {
    const extra: unknown[] = [];
    Object.defineProperty(extra, 'unexpected', { enumerable: true, value: true });
    expect(parseNodeProfile({ projects: extra }).ok).toBe(false);
    expect(parseNodeProfile({ projects: Array.from({ length: 1 }, () => undefined) }).ok).toBe(
      false,
    );
    expect(parseNodeProfile({ projects: new Array(1) }).ok).toBe(false);
  });
});
