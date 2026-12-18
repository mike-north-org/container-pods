import { describe, expect, it } from 'vitest';
import { createLxdDriver } from '../../src/lxd-driver.js';
import type { Exec } from '../../src/exec.js';

describe('LXD inventory', () => {
  function driver(output: string) {
    const exec: Exec = () =>
      Promise.resolve({ exitCode: 0, signal: null, stdout: output, stderr: '' });
    return createLxdDriver({ project: 'default', exec, canStart: () => true });
  }
  const entry = { name: 'ctr-1', type: 'container', status: 'Frozen', config: { 'user.x': 'v' } };

  it('excludes virtual machines without hiding malformed containers', async () => {
    const vm = { name: 'vm-1', type: 'virtual-machine', status: 'Running', config: {} };
    expect(await driver(JSON.stringify([entry, vm])).list()).toHaveLength(1);
    await expect(
      driver(JSON.stringify([entry, { ...entry, config: null }])).list(),
    ).rejects.toThrow();
  });

  it('reports global IPv4 by device and rejects invalid or ambiguous addresses', async () => {
    const network = {
      lan0: { addresses: [{ family: 'inet', address: '203.0.113.7', scope: 'global' }] },
      eth0: { addresses: [{ family: 'inet', address: '203.0.113.8', scope: 'global' }] },
    };
    expect(
      (await driver(JSON.stringify([{ ...entry, state: { network } }])).get('ctr-1'))?.ipv4ByDevice,
    ).toEqual({ lan0: '203.0.113.7', eth0: '203.0.113.8' });
    const bad = {
      lan0: { addresses: [{ family: 'inet', address: 'not-an-ip', scope: 'global' }] },
    };
    await expect(
      driver(JSON.stringify([{ ...entry, state: { network: bad } }])).get('ctr-1'),
    ).rejects.toThrow();
    const ambiguous = {
      lan0: {
        addresses: [
          { family: 'inet', address: '203.0.113.7', scope: 'global' },
          { family: 'inet', address: '203.0.113.8', scope: 'global' },
        ],
      },
    };
    await expect(
      driver(JSON.stringify([{ ...entry, state: { network: ambiguous } }])).get('ctr-1'),
    ).rejects.toThrow();
  });

  it('normalizes known states and retains the original status and metadata', async () => {
    expect(await driver(JSON.stringify([entry])).get('ctr-1')).toMatchObject({
      name: 'ctr-1',
      status: 'frozen',
      rawStatus: 'Frozen',
      metadata: { 'user.x': 'v' },
    });
    expect(
      (await driver(JSON.stringify([{ ...entry, status: 'Unknown' }])).list())[0]?.status,
    ).toBe('other');
  });

  it('returns undefined for an absent exact name', async () => {
    expect(await driver('[]').get('ctr-1')).toBeUndefined();
  });

  it('observes the primary network IPv4 address when present', async () => {
    const state = {
      network: {
        eth0: {
          addresses: [
            { family: 'inet6', address: '::1' },
            { family: 'inet', address: '203.0.113.7', scope: 'global' },
          ],
        },
      },
    };
    expect(
      (await driver(JSON.stringify([{ ...entry, state }])).get('ctr-1'))?.ipv4ByDevice,
    ).toEqual({ eth0: '203.0.113.7' });
  });

  it.each([
    'not json',
    '{}',
    JSON.stringify([entry, entry]),
    JSON.stringify([{ ...entry, status: 42 }]),
    JSON.stringify([{ ...entry, config: { 'user.x': 1 } }]),
    JSON.stringify([{ ...entry, name: 'ctr-1-extra' }]),
  ])('rejects malformed or ambiguous results', async (output) => {
    await expect(driver(output).get('ctr-1')).rejects.toThrow();
  });
});
