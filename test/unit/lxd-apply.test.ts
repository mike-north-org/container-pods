/** Apply reports only observed enforcement and preserves independent outcomes. */
import { describe, expect, it } from 'vitest';
import { createLxdDriver } from '../../src/lxd-driver.js';
import { isApplyResultForRequest, parseApplyRequest } from '../../src/settings.js';
import { FakeLxd } from '../support/fake-lxd.js';
import type { ParsedApplyRequest } from '../../src/settings.js';

describe('LXD apply', () => {
  it('does not enforce a changed observation equal to the member total', async () => {
    const fake = new FakeLxd('apply-test');
    let reads = 0;
    const driver = createLxdDriver({
      project: 'apply-test',
      canStart: () => true,
      exec: async (request) => {
        const result = await fake.exec(request);
        if (request.args?.includes('/1.0/instances/pod/state?project=apply-test') && reads++ === 0)
          return { ...result, stdout: '{"status":"Running","memory":{"total":134217728}}' };
        return result;
      },
    });
    await driver.launch('image', 'pod');
    const request = parseApplyRequest({ memoryMax: { action: 'set', value: 8589934592 } });
    if (!request.ok) throw new Error(request.error);
    const result = await driver.apply('pod', request.value);
    expect(fake.memoryWrites).toBe(1);
    expect(reads).toBe(2);
    expect(result.memoryMax?.status).toBe('configured-only');
  });

  it('does not enforce when only the pre-write observation fails', async () => {
    const fake = new FakeLxd('apply-test');
    let reads = 0;
    const driver = createLxdDriver({
      project: 'apply-test',
      canStart: () => true,
      exec: (request) => {
        if (request.args?.includes('/1.0/instances/pod/state?project=apply-test') && reads++ === 0)
          return Promise.resolve({
            exitCode: 1,
            signal: null,
            stdout: '{"status":"Running","memory":{"total":1}}',
            stderr: 'unavailable',
          });
        return fake.exec(request);
      },
    });
    await driver.launch('image', 'pod');
    const request = parseApplyRequest({ memoryMax: { action: 'set', value: 268435456 } });
    if (!request.ok) throw new Error(request.error);
    const result = await driver.apply('pod', request.value);
    expect(fake.memoryWrites).toBe(1);
    expect(reads).toBe(2);
    expect(result.memoryMax?.status).toBe('configured-only');
  });
  it('uses hosting member resources for enforcement observation', async () => {
    const fake = new FakeLxd('apply-test');
    const reads: string[] = [];
    const driver = createLxdDriver({
      project: 'apply-test',
      canStart: () => true,
      exec: async (request) => {
        const args = request.args ?? [];
        const path = args[3];
        if (args[2] === 'query' && path) reads.push(path);
        if (
          path === '/1.0?project=apply-test' ||
          path === '/1.0?project=apply-test&target=member-b'
        )
          return {
            exitCode: 0,
            signal: null,
            stderr: '',
            stdout: JSON.stringify({
              environment: { server_clustered: true, kernel_architecture: 'x86_64' },
            }),
          };
        if (path === '/1.0/resources?project=apply-test&target=member-b')
          return {
            exitCode: 0,
            signal: null,
            stderr: '',
            stdout: '{"memory":{"total":134217728}}',
          };
        const response = await fake.exec(request);
        if (path === '/1.0/instances/pod?project=apply-test' && !args.includes('--request')) {
          const data = JSON.parse(response.stdout) as Record<string, unknown>;
          return { ...response, stdout: JSON.stringify({ ...data, location: 'member-b' }) };
        }
        return response;
      },
    });
    await driver.launch('image', 'pod');
    const request = parseApplyRequest({ memoryMax: { action: 'set', value: 268435456 } });
    if (!request.ok) throw new Error(request.error);
    expect((await driver.apply('pod', request.value)).memoryMax?.status).toBe('configured-only');
    expect(reads).toContain('/1.0/resources?project=apply-test&target=member-b');
    expect(reads).toContain('/1.0?project=apply-test&target=member-b');
  });
  it.each(['x86_64', 's390x'])('accepts a 4 KiB aligned value on %s', async (architecture) => {
    const fake = new FakeLxd('apply-test');
    fake.architecture = architecture;
    const driver = createLxdDriver({
      exec: fake.exec,
      project: 'apply-test',
      canStart: () => true,
    });
    await driver.launch('image', 'pod');
    const request = parseApplyRequest({ memoryMax: { action: 'set', value: 268439552 } });
    if (!request.ok) throw new Error(request.error);
    expect((await driver.apply('pod', request.value)).memoryMax?.status).toBe('enforced');
  });

  it('fails before writing when clustered placement is unavailable', async () => {
    const fake = new FakeLxd('apply-test');
    const driver = createLxdDriver({
      project: 'apply-test',
      canStart: () => true,
      exec: (request) =>
        request.args?.includes('/1.0?project=apply-test')
          ? Promise.resolve({
              exitCode: 0,
              signal: null,
              stdout: '{"environment":{"server_clustered":true}}',
              stderr: '',
            })
          : fake.exec(request),
    });
    await driver.launch('image', 'pod');
    const before = fake.writes;
    const request = parseApplyRequest({ memoryMax: { action: 'set', value: 268435456 } });
    if (!request.ok) throw new Error(request.error);
    expect((await driver.apply('pod', request.value)).memoryMax?.status).toBe('failed');
    expect(fake.writes).toBe(before);
  });
  it('does not mistake an unchanged fallback for an enforced limit', async () => {
    const fake = new FakeLxd('apply-test');
    fake.memoryObservation = '268435456';
    const driver = createLxdDriver({
      exec: fake.exec,
      project: 'apply-test',
      canStart: () => true,
    });
    await driver.launch('image', 'pod');
    const request = parseApplyRequest({ memoryMax: { action: 'set', value: 268435456 } });
    if (!request.ok) throw new Error(request.error);
    expect((await driver.apply('pod', request.value)).memoryMax?.status).toBe('configured-only');
  });

  it('uses the hosting member architecture before writing', async () => {
    const fake = new FakeLxd('apply-test');
    const driver = createLxdDriver({
      project: 'apply-test',
      canStart: () => true,
      exec: async (request) => {
        const args = request.args ?? [];
        if (args.includes('/1.0?project=apply-test'))
          return {
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify({
              environment: { server_clustered: true, kernel_architecture: 'x86_64' },
            }),
            stderr: '',
          };
        if (args.includes('/1.0?project=apply-test&target=member-b'))
          return {
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify({
              environment: { server_clustered: true, kernel_architecture: 'aarch64' },
            }),
            stderr: '',
          };
        const result = await fake.exec(request);
        if (args.includes('/1.0/instances/pod?project=apply-test') && !args.includes('--request')) {
          const data = JSON.parse(result.stdout) as Record<string, unknown>;
          return { ...result, stdout: JSON.stringify({ ...data, location: 'member-b' }) };
        }
        return result;
      },
    });
    await driver.launch('image', 'pod');
    const before = fake.writes;
    const request = parseApplyRequest({ memoryMax: { action: 'set', value: 268439552 } });
    if (!request.ok) throw new Error(request.error);
    expect((await driver.apply('pod', request.value)).memoryMax?.status).toBe('unsupported');
    expect(fake.writes).toBe(before);
  });
  it('treats node-sized results as ambiguous and omits leave and absent settings', async () => {
    const fake = new FakeLxd('apply-test');
    const driver = createLxdDriver({
      exec: fake.exec,
      project: 'apply-test',
      canStart: () => true,
    });
    await driver.launch('image', 'pod');
    const request = parseApplyRequest({
      memoryMax: { action: 'set', value: 8589934592 },
      nice: { action: 'leave' },
    });
    if (!request.ok) throw new Error(request.error);
    const result = await driver.apply('pod', request.value);
    expect(result.memoryMax?.status).toBe('configured-only');
    if (result.memoryMax?.status === 'configured-only')
      expect(result.memoryMax.reason).toContain('ambiguous');
    expect(isApplyResultForRequest(result, request.value)).toBe(true);
    const noChange = parseApplyRequest({ nice: { action: 'leave' } });
    if (!noChange.ok) throw new Error(noChange.error);
    const empty = await driver.apply('pod', noChange.value);
    expect(Object.keys(empty)).toEqual([]);
    expect(isApplyResultForRequest(empty, noChange.value)).toBe(true);
  });
  it('uses project-scoped exact patches and supports a detached method', async () => {
    const fake = new FakeLxd('apply-test');
    const writes: (readonly string[])[] = [];
    let commands = 0;
    const driver = createLxdDriver({
      project: 'apply-test',
      canStart: () => true,
      exec: (request) => {
        commands++;
        if (request.args?.includes('PATCH') || request.args?.includes('set'))
          writes.push(request.args);
        return fake.exec(request);
      },
    });
    await driver.launch('image', 'pod');
    const apply = driver.apply;
    for (const action of [{ action: 'set', value: 268435456 }, { action: 'clear' }] as const) {
      const request = parseApplyRequest({ memoryMax: action });
      if (!request.ok) throw new Error(request.error);
      const result = await apply('pod', request.value);
      expect(result.memoryMax?.status).toBe(
        action.action === 'set' ? 'enforced' : 'configured-only',
      );
      expect(isApplyResultForRequest(result, request.value)).toBe(true);
    }
    expect(writes).toEqual([
      [
        'LXC_ALIASES=1',
        'lxc',
        'query',
        '/1.0/instances/pod?project=apply-test',
        '--request',
        'PATCH',
        '--data',
        '{"config":{"limits.memory":"268435456"}}',
        '--wait',
      ],
      [
        'LXC_ALIASES=1',
        'lxc',
        'query',
        '/1.0/instances/pod?project=apply-test',
        '--request',
        'PATCH',
        '--data',
        '{"config":{"limits.memory":""}}',
        '--wait',
      ],
    ]);
    const before = writes.length;
    const beforeCommands = commands;
    const unsupported = parseApplyRequest({
      cpuWeight: { action: 'clear' },
      nice: { action: 'set', value: 1 },
      extensions: { x: { action: 'clear' } },
    });
    if (!unsupported.ok) throw new Error(unsupported.error);
    expect(isApplyResultForRequest(await apply('pod', unsupported.value), unsupported.value)).toBe(
      true,
    );
    expect(writes).toHaveLength(before);
    expect(commands).toBe(beforeCommands);
  });
  it('uses the instance state response instead of guest output', async () => {
    const fake = new FakeLxd('apply-test');
    const driver = createLxdDriver({
      exec: async (request) => {
        const response = await fake.exec(request);
        if (request.args?.includes('/1.0/instances/pod/state?project=apply-test'))
          return {
            ...response,
            stdout: JSON.stringify({ status: 'Running', memory: { total: 123 } }),
          };
        return response;
      },
      project: 'apply-test',
      canStart: () => true,
    });
    await driver.launch('image', 'pod');
    const request = parseApplyRequest({ memoryMax: { action: 'set', value: 268435456 } });
    if (!request.ok) throw new Error(request.error);
    const result = await driver.apply('pod', request.value);
    expect(result.memoryMax?.status).toBe('configured-only');
    if (result.memoryMax?.status === 'configured-only')
      expect(result.memoryMax.reason).toContain('123');
  });
  it('does not clear a limit supplied by an attached profile', async () => {
    const fake = new FakeLxd('apply-test');
    fake.profileMemory = '268435456';
    const driver = createLxdDriver({
      exec: fake.exec,
      project: 'apply-test',
      canStart: () => true,
    });
    await driver.launch('image', 'pod');
    const beforeWrites = fake.writes;
    const request = parseApplyRequest({ memoryMax: { action: 'clear' } });
    if (!request.ok) throw new Error(request.error);
    expect((await driver.apply('pod', request.value)).memoryMax?.status).toBe('unsupported');
    expect(fake.memoryWrites).toBe(0);
    expect(fake.writes).toBe(beforeWrites);
  });
  it.each([
    ['virtual-machine', 'hard'],
    ['container', 'soft'],
  ])('refuses %s with %s memory enforcement before writing', async (type, enforce) => {
    const fake = new FakeLxd('apply-test');
    const driver = createLxdDriver({
      exec: async (request) => {
        const result = await fake.exec(request);
        if (
          request.args?.includes('/1.0/instances/pod?project=apply-test') &&
          !request.args.includes('--request')
        ) {
          return {
            ...result,
            stdout: JSON.stringify({
              type,
              expanded_config: { 'limits.memory.enforce': enforce },
              profiles: [],
            }),
          };
        }
        return result;
      },
      project: 'apply-test',
      canStart: () => true,
    });
    await driver.launch('image', 'pod');
    const beforeWrites = fake.writes;
    const request = parseApplyRequest({ memoryMax: { action: 'set', value: 268435456 } });
    if (!request.ok) throw new Error(request.error);
    expect((await driver.apply('pod', request.value)).memoryMax?.status).toBe('unsupported');
    expect(fake.memoryWrites).toBe(0);
    expect(fake.writes).toBe(beforeWrites);
  });
  it('does not write an unaligned memory limit', async () => {
    const fake = new FakeLxd('apply-test');
    const driver = createLxdDriver({
      exec: fake.exec,
      project: 'apply-test',
      canStart: () => true,
    });
    await driver.launch('image', 'pod');
    const beforeWrites = fake.writes;
    const request = parseApplyRequest({ memoryMax: { action: 'set', value: 268435457 } });
    if (!request.ok) throw new Error(request.error);
    const result = await driver.apply('pod', request.value);
    expect(result.memoryMax?.status).toBe('unsupported');
    expect(fake.memoryWrites).toBe(0);
    expect(fake.writes).toBe(beforeWrites);
  });

  it('requires 64 KiB alignment for an unfamiliar architecture', async () => {
    const fake = new FakeLxd('apply-test');
    fake.architecture = 'aarch64';
    const driver = createLxdDriver({
      exec: fake.exec,
      project: 'apply-test',
      canStart: () => true,
    });
    await driver.launch('image', 'pod');
    const beforeWrites = fake.writes;
    const request = parseApplyRequest({ memoryMax: { action: 'set', value: 268439552 } });
    if (!request.ok) throw new Error(request.error);
    expect((await driver.apply('pod', request.value)).memoryMax?.status).toBe('unsupported');
    expect(fake.memoryWrites).toBe(0);
    expect(fake.writes).toBe(beforeWrites);
  });
  it('rejects unparsed requests and invalid names before commands', async () => {
    const fake = new FakeLxd('apply-test');
    let commands = 0;
    const driver = createLxdDriver({
      exec: (request) => {
        commands++;
        return fake.exec(request);
      },
      project: 'apply-test',
      canStart: () => true,
    });
    await expect(driver.apply('pod', {} as ParsedApplyRequest)).rejects.toThrow(TypeError);
    const request = parseApplyRequest({ memoryMax: { action: 'clear' } });
    if (!request.ok) throw new Error(request.error);
    await expect(driver.apply('../bad', request.value)).rejects.toThrow();
    expect(commands).toBe(0);
  });
  it('reports an observed memory limit and clears it', async () => {
    const fake = new FakeLxd('apply-test');
    const driver = createLxdDriver({
      exec: fake.exec,
      project: 'apply-test',
      canStart: () => true,
    });
    await driver.launch('image', 'pod');
    await driver.setMetadata('pod', { 'user.example': 'preserved' });
    for (const action of [{ action: 'set', value: 268435456 }, { action: 'clear' }] as const) {
      const parsed = parseApplyRequest({ memoryMax: action, nice: { action: 'leave' } });
      if (!parsed.ok) throw new Error(parsed.error);
      const result = await driver.apply('pod', parsed.value);
      expect(result.memoryMax?.status).toBe(
        action.action === 'set' ? 'enforced' : 'configured-only',
      );
      expect(isApplyResultForRequest(result, parsed.value)).toBe(true);
    }
    expect((await driver.get('pod'))?.metadata['user.example']).toBe('preserved');
  });

  it('reports stopped and mismatched observations without claiming enforcement', async () => {
    const fake = new FakeLxd('apply-test');
    const driver = createLxdDriver({
      exec: fake.exec,
      project: 'apply-test',
      canStart: () => true,
    });
    await driver.create('image', 'pod');
    const request = parseApplyRequest({ memoryMax: { action: 'set', value: 268435456 } });
    if (!request.ok) throw new Error(request.error);
    expect((await driver.apply('pod', request.value)).memoryMax?.status).toBe('configured-only');
    await driver.start('pod');
    fake.memoryObservation = '123';
    const outcome = (await driver.apply('pod', request.value)).memoryMax;
    expect(outcome?.status).toBe('configured-only');
    if (outcome?.status === 'configured-only') expect(outcome.reason).toContain('123');
    await driver.pause('pod');
    expect((await driver.apply('pod', request.value)).memoryMax?.status).toBe('configured-only');
  });

  it('reports an unreadable effective value without claiming enforcement', async () => {
    const fake = new FakeLxd('apply-test');
    const driver = createLxdDriver({
      exec: (request) =>
        request.args?.includes('/1.0/instances/pod/state?project=apply-test')
          ? Promise.resolve({
              exitCode: 1,
              signal: null,
              stdout: '{"memory":{"total":268435456}}',
              stderr: 'unreadable',
            })
          : fake.exec(request),
      project: 'apply-test',
      canStart: () => true,
    });
    await driver.launch('image', 'pod');
    const request = parseApplyRequest({ memoryMax: { action: 'set', value: 268435456 } });
    if (!request.ok) throw new Error(request.error);
    const outcome = (await driver.apply('pod', request.value)).memoryMax;
    expect(outcome?.status).toBe('configured-only');
    if (outcome?.status === 'configured-only') expect(outcome.reason).toContain('unreadable');
  });

  it('continues after a refusal and never writes unsupported settings', async () => {
    const fake = new FakeLxd('apply-test');
    const driver = createLxdDriver({
      exec: fake.exec,
      project: 'apply-test',
      canStart: () => true,
    });
    await driver.launch('image', 'pod');
    fake.memoryRefusal = 'denied';
    const request = parseApplyRequest({
      memoryMax: { action: 'set', value: 268435456 },
      cpuWeight: { action: 'set', value: 500 },
      nice: { action: 'clear' },
      extensions: { example: { action: 'set', value: true }, untouched: { action: 'leave' } },
    });
    if (!request.ok) throw new Error(request.error);
    const result = await driver.apply('pod', request.value);
    expect(result.memoryMax?.status).toBe('failed');
    if (result.memoryMax?.status === 'failed') expect(result.memoryMax.error).toContain('denied');
    expect(result.cpuWeight?.status).toBe('unsupported');
    if (result.cpuWeight?.status === 'unsupported')
      expect(result.cpuWeight.reason).toContain('0–10');
    expect(result.nice?.status).toBe('unsupported');
    expect(result.extensions?.['example']?.status).toBe('unsupported');
    expect(result.extensions?.['untouched']).toBeUndefined();
    expect(isApplyResultForRequest(result, request.value)).toBe(true);
    expect(fake.memoryWrites).toBe(1);
    const unsupported = parseApplyRequest({
      cpuWeight: { action: 'clear' },
      nice: { action: 'set', value: 1 },
      extensions: { x: { action: 'clear' } },
    });
    if (!unsupported.ok) throw new Error(unsupported.error);
    await driver.apply('pod', unsupported.value);
    expect(fake.memoryWrites).toBe(1);
  });
});
