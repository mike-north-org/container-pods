/** Installation is allowed only after an unambiguous successful inventory. */
import { expect, it } from 'vitest';
import { parseSnapdInventory } from '../../src/lxd/bootstrap-snap.js';

it('preserves the exact tracked channel from the snapd response', () => {
  expect(
    parseSnapdInventory(
      JSON.stringify({
        type: 'sync',
        'status-code': 200,
        result: [{ name: 'lxd', revision: '123', 'tracking-channel': '5.21/stable/branch' }],
      }),
    ),
  ).toEqual({ channel: '5.21/stable/branch', revision: '123' });
});

it('recognizes an empty snapd result without relying on a client message', () => {
  expect(parseSnapdInventory('{"type":"sync","status-code":200,"result":[]}')).toBeUndefined();
});

it('accepts an integer revision without losing its identity', () => {
  const response = {
    type: 'sync',
    'status-code': 200,
    result: [{ name: 'lxd', revision: 123, 'tracking-channel': '5.21/stable' }],
  };
  expect(parseSnapdInventory(JSON.stringify(response))).toEqual({
    channel: '5.21/stable',
    revision: '123',
  });
});

it.each([
  '',
  '{"type":"sync","status-code":200}',
  '{"type":"error","status-code":200,"result":[]}',
  '{"type":"sync","status-code":200,"result":[{},{}]}',
  '{"type":"sync","status-code":200,"result":[{"name":"lxd","revision":"x","tracking-channel":"5.21/stable"}]}',
  '{"type":"sync","status-code":200,"result":[{"name":"lxd","revision":0,"tracking-channel":"5.21/stable"}]}',
  '{"type":"sync","status-code":200,"result":[{"name":"lxd","revision":"0","tracking-channel":"5.21/stable"}]}',
  '{"type":"sync","status-code":200,"result":[{"name":"lxd","revision":"1","tracking-channel":"5.21/stable"},{"name":"lxd","revision":"2","tracking-channel":"5.21/stable"}]}',
])('refuses malformed or ambiguous inventory', (output) => {
  expect(() => parseSnapdInventory(output)).toThrow(TypeError);
});
