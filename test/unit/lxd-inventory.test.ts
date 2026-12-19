import { describe, expect, it } from 'vitest';
import { createLxdDriver } from '../../src/lxd-driver.js';
import type { Exec } from '../../src/exec.js';

describe('LXD inventory', () => {
  function driver(output: string) {
    let listed = false;
    const exec: Exec = (request) => {
      if (request.args?.[2] === 'remote')
        return Promise.resolve({ exitCode: 0, signal: null, stdout: 'local\n', stderr: '' });
      if (request.args?.[2] === 'query')
        return Promise.resolve({ exitCode: 0, signal: null, stdout: '{"config":{}}', stderr: '' });
      let stdout = output;
      try {
        const data: unknown = JSON.parse(output);
        if (Array.isArray(data)) {
          let rows = data as Record<string, unknown>[];
          if (listed && request.args?.at(-1)?.startsWith('^')) {
            const name = request.args.at(-1)?.slice(1, -1);
            rows = rows.filter((row) => row.name === name);
          }
          if (!request.args?.includes('--') || request.args.at(-1) === 'local:') listed = true;
          stdout = JSON.stringify(
            rows.map((row) => ({
              ...row,
              expanded_devices: {
                root: { type: 'disk', path: '/', pool: 'pool' },
                ...(row.expanded_devices as object | undefined),
              },
            })),
          );
        }
      } catch {
        /* Preserve malformed inventory for the parser. */
      }
      return Promise.resolve({ exitCode: 0, signal: null, stdout, stderr: '' });
    };
    return createLxdDriver({ project: 'default', exec, canStart: () => true });
  }
  const entry = { name: 'ctr-1', type: 'container', status: 'Frozen', config: { 'user.x': 'v' } };

  it('rejects mismatched or malformed projects before classifying an exact row', async () => {
    for (const type of ['container', 'virtual-machine']) {
      for (const project of ['other', null, 42]) {
        await expect(
          driver(JSON.stringify([{ ...entry, type, project }])).get('ctr-1'),
        ).rejects.toMatchObject({ name: 'LxdInventoryError', reason: 'invalid-response' });
      }
    }
  });

  it('treats prototype names as ordinary observed interface keys', async () => {
    const row = { ...entry, state: { network: { eth0: { addresses: [] } } } };
    expect(
      (await driver(JSON.stringify([row])).get('ctr-1'))?.ipv4ByInterface?.['constructor'],
    ).toBeUndefined();
    const network = JSON.parse(
      '{"constructor":{"addresses":[{"family":"inet","address":"192.0.2.1","scope":"global"}]}}',
    ) as unknown;
    expect(
      (await driver(JSON.stringify([{ ...entry, state: { network } }])).get('ctr-1'))
        ?.ipv4ByInterface?.['constructor'],
    ).toEqual([{ address: '192.0.2.1', scope: 'global' }]);
  });

  it('distinguishes absence, other types, and untrustworthy exact results', async () => {
    await expect(driver('[]').requireInstance('ctr-1')).rejects.toMatchObject({
      name: 'LxdInstanceNotFoundError',
      instanceName: 'ctr-1',
      project: 'default',
    });
    for (const type of ['virtual-machine', 'future-kind']) {
      await expect(driver(JSON.stringify([{ ...entry, type }])).get('ctr-1')).rejects.toMatchObject(
        { name: 'LxdWrongInstanceTypeError', actualType: type },
      );
    }
    await expect(
      driver(JSON.stringify([entry, { ...entry, type: 'virtual-machine' }])).get('ctr-1'),
    ).rejects.toMatchObject({ name: 'LxdInventoryError', reason: 'ambiguous' });
    await expect(
      driver(JSON.stringify([{ ...entry, name: 'other' }])).get('ctr-1'),
    ).rejects.toMatchObject({ name: 'LxdInventoryError', reason: 'invalid-response' });
  });

  it('validates names before dispatch and scopes the exact list to the selected project', async () => {
    const requests: Parameters<Exec>[0][] = [];
    const exec: Exec = (request) => {
      requests.push(request);
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: request.args?.[2] === 'remote' ? 'local\n' : '[]',
        stderr: '',
      });
    };
    const subject = createLxdDriver({ exec, project: 'chosen', canStart: () => true });
    await expect(subject.get('invalid-')).rejects.toThrow();
    await expect(subject.get('42')).rejects.toThrow();
    await expect(subject.requireInstance('42')).rejects.toThrow();
    expect(requests).toHaveLength(0);
    await subject.get('ctr-1');
    expect(requests[1]?.args).toEqual([
      'LXC_ALIASES=1',
      'lxc',
      '--project',
      'chosen',
      'list',
      '--format',
      'json',
      '--',
      'local:',
      '^ctr-1$',
    ]);
  });

  it('retains ordered interface addresses independently of device mappings', async () => {
    const state = {
      network: {
        eth0: {
          addresses: [
            { family: 'inet', address: '169.254.1.1', scope: 'link' },
            { family: 'inet', address: '192.0.2.1', scope: 'global' },
          ],
        },
        empty: { addresses: [] },
      },
    };
    const result = await driver(
      JSON.stringify([
        { ...entry, state, expanded_devices: { uplink: { type: 'nic', name: 'eth0' } } },
      ]),
    ).get('ctr-1');
    expect(result?.ipv4ByInterface).toEqual({
      eth0: [
        { address: '169.254.1.1', scope: 'link' },
        { address: '192.0.2.1', scope: 'global' },
      ],
      empty: [],
    });
    expect(result?.ipv4ByDevice).toEqual({ uplink: ['192.0.2.1'] });
    expect(result?.ipv4ByInterface?.['uplink']).toBeUndefined();
  });

  it('excludes virtual machines without hiding malformed containers', async () => {
    const vm = { name: 'vm-1', type: 'virtual-machine', status: 'Running', config: {} };
    expect(await driver(JSON.stringify([entry, vm])).list()).toHaveLength(1);
    await expect(
      driver(JSON.stringify([{ ...vm, status: 42, config: null }])).list(),
    ).rejects.toThrow();
    await expect(
      driver(JSON.stringify([entry, { ...entry, config: null }])).list(),
    ).rejects.toThrow();
  });

  it('reports all global IPv4 addresses by LXD device key and rejects invalid values', async () => {
    const network = {
      lan0: { addresses: [{ family: 'inet', address: '203.0.113.7', scope: 'global' }] },
      eth0: { addresses: [{ family: 'inet', address: '203.0.113.8', scope: 'global' }] },
    };
    const expanded_devices = {
      uplink: { type: 'nic', name: 'lan0' },
      eth0: { type: 'nic', name: 'eth0' },
    };
    expect(
      (
        await driver(JSON.stringify([{ ...entry, expanded_devices, state: { network } }])).get(
          'ctr-1',
        )
      )?.ipv4ByDevice,
    ).toEqual({ uplink: ['203.0.113.7'], eth0: ['203.0.113.8'] });
    const bad = {
      lan0: { addresses: [{ family: 'inet', address: 'not-an-ip', scope: 'global' }] },
    };
    await expect(
      driver(JSON.stringify([{ ...entry, expanded_devices, state: { network: bad } }])).get(
        'ctr-1',
      ),
    ).rejects.toThrow();
    const ambiguous = {
      lan0: {
        addresses: [
          { family: 'inet', address: '203.0.113.7', scope: 'global' },
          { family: 'inet', address: '203.0.113.8', scope: 'global' },
        ],
      },
    };
    expect(
      (
        await driver(
          JSON.stringify([{ ...entry, expanded_devices, state: { network: ambiguous } }]),
        ).get('ctr-1')
      )?.ipv4ByDevice,
    ).toEqual({ uplink: ['203.0.113.7', '203.0.113.8'] });
    const badScope = {
      lan0: { addresses: [{ family: 'inet', address: '203.0.113.7', scope: 'bogus' }] },
    };
    await expect(
      driver(JSON.stringify([{ ...entry, expanded_devices, state: { network: badScope } }])).get(
        'ctr-1',
      ),
    ).rejects.toThrow();
    const badIPv6Scope = {
      lan0: { addresses: [{ family: 'inet6', address: '::1', scope: 'bogus' }] },
    };
    await expect(
      driver(
        JSON.stringify([{ ...entry, expanded_devices, state: { network: badIPv6Scope } }]),
      ).get('ctr-1'),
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
            { family: 'inet6', address: '::1', scope: 'local' },
            { family: 'inet', address: '203.0.113.7', scope: 'global' },
          ],
        },
      },
    };
    expect(
      (
        await driver(
          JSON.stringify([
            { ...entry, expanded_devices: { eth0: { type: 'nic', name: 'eth0' } }, state },
          ]),
        ).get('ctr-1')
      )?.ipv4ByDevice,
    ).toEqual({ eth0: ['203.0.113.7'] });
  });

  it('maps auto-assigned guest interfaces through volatile device metadata', async () => {
    const state = {
      network: {
        eth0: { addresses: [{ family: 'inet', address: '203.0.113.7', scope: 'global' }] },
      },
    };
    const instance = {
      ...entry,
      config: { 'volatile.uplink.name': 'eth0' },
      expanded_devices: { uplink: { type: 'nic' } },
      state,
    };
    expect((await driver(JSON.stringify([instance])).get('ctr-1'))?.ipv4ByDevice).toEqual({
      uplink: ['203.0.113.7'],
    });
  });

  it('lists a stopped instance whose device key has no assigned interface', async () => {
    const instance = {
      ...entry,
      status: 'Stopped',
      expanded_devices: { 'development-uplink': { type: 'nic' } },
    };
    const observed = await driver(JSON.stringify([instance])).list();
    expect(observed[0]?.name).toBe('ctr-1');
    expect(observed[0]?.ipv4ByDevice).toBeUndefined();
    expect((await driver(JSON.stringify([instance])).get('ctr-1'))?.name).toBe('ctr-1');
  });

  it.each([false, 0, 'bad name', 'bad/name', 'bad:name', 'x'.repeat(16)])(
    'rejects malformed configured NIC name %j instead of falling back',
    async (value) => {
      const instance = {
        ...entry,
        config: { 'volatile.uplink.name': 'eth0' },
        expanded_devices: { uplink: { type: 'nic', name: value } },
      };
      await expect(driver(JSON.stringify([instance])).get('ctr-1')).rejects.toThrow();
    },
  );

  it('uses the volatile interface for an empty configured name', async () => {
    const instance = {
      ...entry,
      config: { 'volatile.uplink.name': 'eth0' },
      expanded_devices: { uplink: { type: 'nic', name: '' } },
      state: {
        network: {
          eth0: { addresses: [{ family: 'inet', address: '203.0.113.7', scope: 'global' }] },
        },
      },
    };
    expect((await driver(JSON.stringify([instance])).get('ctr-1'))?.ipv4ByDevice).toEqual({
      uplink: ['203.0.113.7'],
    });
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
