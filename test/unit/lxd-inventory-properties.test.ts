/** Malformed or hostile inventory never becomes a pod observation the provider did not report. */
import { describe, expect, it } from 'vitest';
import {
  LxdInventoryError,
  parseAmbientExactInventory,
  parseExactInventory,
  parseInventory,
} from '../../src/lxd/inventory.js';
import { hasPendingOperation } from '../../src/lxd/operations.js';
import {
  forEachCase,
  reportsOnly,
  seededCases,
  structuralMutations,
  type SeededRandom,
} from '../support/seeded-cases.js';

const instance = {
  name: 'ctr-1',
  project: 'default',
  type: 'container',
  status: 'Running',
  config: { 'user.token': 'private-canary', 'volatile.lan.name': 'eth1' },
  expanded_devices: {
    root: { type: 'disk', path: '/', pool: 'pool-a' },
    wan: { type: 'nic', name: 'eth0' },
    lan: { type: 'nic' },
  },
  state: {
    network: {
      eth0: {
        addresses: [
          { family: 'inet', address: '192.0.2.1', scope: 'global' },
          { family: 'inet', address: '169.254.0.1', scope: 'link' },
          { family: 'inet6', address: '2001:db8::1', scope: 'global' },
        ],
      },
      eth1: { addresses: [{ family: 'inet', address: '192.0.2.2', scope: 'global' }] },
    },
  },
};

/** Names that differ from a target only by case, affix, or encoding. */
const similarNames = ['ctr-1', 'ctr-10', 'ctr-', 'xctr-1', 'CTR-1', 'ctr.1', 'ctr%2D1', 'ctr‐1'];

describe('LXD inventory properties', () => {
  it('rejects or omits every single malformed field instead of reporting another value', async () => {
    const reference = parseExactInventory(JSON.stringify([instance]), 'ctr-1', 'default')?.pod;
    expect(reference).toMatchObject({
      ipv4ByDevice: { wan: ['192.0.2.1'], lan: ['192.0.2.2'] },
      ipv4ByInterface: { eth0: [{ scope: 'global' }, { scope: 'link' }], eth1: [{}] },
    });
    await forEachCase(structuralMutations([instance]), ({ payload }) => {
      const output = JSON.stringify(payload);
      for (const parse of [
        () => parseInventory(output)[0],
        () => parseExactInventory(output, 'ctr-1', 'default')?.pod,
        () => parseAmbientExactInventory(output, 'ctr-1'),
      ]) {
        let pod;
        try {
          pod = parse();
        } catch (error) {
          expect(error).toBeInstanceOf(LxdInventoryError);
          expect((error as Error).message).toBe('Invalid LXD inventory: invalid-response');
          continue;
        }
        // Only removing the whole row leaves a valid response without the pod.
        if (pod === undefined) {
          expect(payload).toEqual([]);
          continue;
        }
        expect(pod).toMatchObject({ name: 'ctr-1', status: 'running', rawStatus: 'Running' });
        expect(reportsOnly(pod, reference)).toBe(true);
      }
    });
  });

  it('never selects a similarly named, duplicated, or foreign-project instance', async () => {
    const generate = (random: SeededRandom) =>
      Array.from({ length: random.int(4) }, () => ({
        ...instance,
        name: random.pick(similarNames),
        project: random.pick(['default', 'default', 'other']),
      }));
    await forEachCase(seededCases(400, generate), ({ input: rows }) => {
      const output = JSON.stringify(rows);
      const matches = rows.filter((row) => row.name === 'ctr-1');

      const ambient = () => parseAmbientExactInventory(output, 'ctr-1');
      if (matches.length > 1) expect(ambient).toThrow('Invalid LXD inventory: ambiguous');
      else expect(ambient()?.name).toBe(matches[0]?.name);

      const scoped = () => parseExactInventory(output, 'ctr-1', 'default');
      if (rows.length === 0) expect(scoped()).toBeUndefined();
      else if (rows.length === 1 && matches[0]?.project === 'default')
        expect(scoped()?.pod.name).toBe('ctr-1');
      else expect(scoped).toThrow(LxdInventoryError);
    });
  });

  it('keeps devices and interfaces whose names collide with object properties', () => {
    for (const key of ['__proto__', 'constructor', 'toString']) {
      const row = {
        ...instance,
        // JSON.parse creates an own property for every key, as a provider response does.
        expanded_devices: JSON.parse(`{"${key}":{"type":"nic","name":"${key}"}}`) as unknown,
        state: {
          network: JSON.parse(
            `{"${key}":{"addresses":[{"family":"inet","address":"192.0.2.9","scope":"global"}]}}`,
          ) as unknown,
        },
      };
      const pod = parseInventory(JSON.stringify([row]))[0];
      expect(Object.entries(pod?.ipv4ByDevice ?? {})).toEqual([[key, ['192.0.2.9']]]);
      expect(Object.entries(pod?.ipv4ByInterface ?? {})).toEqual([
        [key, [{ address: '192.0.2.9', scope: 'global' }]],
      ]);
    }
  });
});

describe('LXD operation properties', () => {
  it('counts every malformed row and matches only the encoded target', async () => {
    const targets = ['ctr-1', 'ctr%2D1', 'a?project=other', 'a#b', 'a&b;c', 'é', '名前'];
    type Row = { kind: 'match' | 'other' | 'malformed'; operation: unknown };
    const generate = (random: SeededRandom) => {
      const target = random.pick(targets);
      const at = (name: string, project: string) =>
        `/1.0/instances/${encodeURIComponent(name)}?project=${project}`;
      const url = (resource: string) => ({ status_code: 103, metadata: { entity_url: resource } });
      const makeRow: readonly (() => Row)[] = [
        () => ({ kind: 'match', operation: url(at(target, 'work')) }),
        () => ({ kind: 'other', operation: url(at(target, 'work-2')) }),
        () => ({ kind: 'other', operation: url(at(`${target}0`, 'work')) }),
        () => ({ kind: 'other', operation: { ...url(at(target, 'work')), status_code: 200 } }),
        () => ({ kind: 'malformed', operation: random.pick([null, [], 'row', 7, {}]) }),
        () => ({ kind: 'malformed', operation: url(`${at(target, 'work')}&project=work`) }),
        () => ({ kind: 'malformed', operation: url(`/1.0/instances/x/..${at(target, 'work')}`) }),
        () => ({
          kind: 'malformed',
          operation: { status_code: 103, resources: { instances: [at('x', 'work'), null] } },
        }),
      ];
      return {
        target,
        rows: Array.from({ length: random.int(5) }, () => random.pick(makeRow)()),
      };
    };
    await forEachCase(seededCases(400, generate), ({ input: { target, rows } }) => {
      const output = JSON.stringify(rows.map((row) => row.operation));
      expect(hasPendingOperation(output, target, 'work')).toEqual({
        pending: rows.some((row) => row.kind === 'match'),
        skipped: rows.filter((row) => row.kind === 'malformed').length,
      });
    });
  });
});
