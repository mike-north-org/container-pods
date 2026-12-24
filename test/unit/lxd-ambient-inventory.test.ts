import { describe, expect, it } from 'vitest';
import { parseAmbientExactInventory } from '../../src/lxd/inventory.js';
import { LxdAmbientWrongInstanceTypeError } from '../../src/index.js';

describe('ambient exact inventory', () => {
  it('selects the exact name and leaves identity absent', () => {
    const row = { name: 'example', type: 'container', status: 'Stopped', config: {} };
    const result = parseAmbientExactInventory(
      JSON.stringify([{ ...row, name: 'other' }, row]),
      'example',
    );
    expect(result).toMatchObject({ name: 'example', status: 'stopped' });
    expect(result?.instanceId).toBeUndefined();
  });

  it('does not attach a reported project to an ambient wrong-type error', () => {
    let caught: unknown;
    try {
      parseAmbientExactInventory(
        JSON.stringify([{ name: 'example', type: 'virtual-machine', project: 'chosen' }]),
        'example',
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(LxdAmbientWrongInstanceTypeError);
    expect(caught).not.toHaveProperty('project');
    expect(() =>
      parseAmbientExactInventory(
        JSON.stringify([{ name: 'example', type: 'virtual-machine', project: 'chosen' }]),
        'example',
      ),
    ).toThrow(
      expect.objectContaining({
        name: 'LxdAmbientWrongInstanceTypeError',
        actualType: 'virtual-machine',
      }),
    );
  });

  it('rejects a row without a valid name before selecting an exact match', () => {
    expect(() =>
      parseAmbientExactInventory(JSON.stringify([{ type: 'container' }]), 'example'),
    ).toThrow(expect.objectContaining({ reason: 'invalid-response' }));
  });
});
