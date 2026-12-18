/** Apply reports only observed enforcement and preserves independent outcomes. */
import { describe, expect, it } from 'vitest';
import { createLxdDriver } from '../../src/lxd-driver.js';
import { isApplyResultForRequest, parseApplyRequest } from '../../src/settings.js';
import { FakeLxd } from '../support/fake-lxd.js';
import type { ParsedApplyRequest } from '../../src/settings.js';

describe('LXD apply', () => {
  it('rejects unparsed requests and invalid names before commands', async () => {
    const fake = new FakeLxd();
    let commands = 0;
    const driver = createLxdDriver({
      exec: (request) => {
        commands++;
        return fake.exec(request);
      },
      project: 'default',
      canStart: () => true,
    });
    await expect(driver.apply('pod', {} as ParsedApplyRequest)).rejects.toThrow(TypeError);
    const request = parseApplyRequest({ memoryMax: { action: 'clear' } });
    if (!request.ok) throw new Error(request.error);
    await expect(driver.apply('../bad', request.value)).rejects.toThrow();
    expect(commands).toBe(0);
  });
  it('reports an observed memory limit and clears it', async () => {
    const fake = new FakeLxd();
    const driver = createLxdDriver({ exec: fake.exec, project: 'default', canStart: () => true });
    await driver.launch('image', 'pod');
    await driver.setMetadata('pod', { 'user.example': 'preserved' });
    for (const action of [{ action: 'set', value: 268435456 }, { action: 'clear' }] as const) {
      const parsed = parseApplyRequest({ memoryMax: action, nice: { action: 'leave' } });
      if (!parsed.ok) throw new Error(parsed.error);
      const result = await driver.apply('pod', parsed.value);
      expect(result.memoryMax?.status).toBe('enforced');
      expect(isApplyResultForRequest(result, parsed.value)).toBe(true);
    }
    expect((await driver.get('pod'))?.metadata['user.example']).toBe('preserved');
  });

  it('reports stopped and mismatched observations without claiming enforcement', async () => {
    const fake = new FakeLxd();
    const driver = createLxdDriver({ exec: fake.exec, project: 'default', canStart: () => true });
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
    const fake = new FakeLxd();
    const driver = createLxdDriver({
      exec: (request) =>
        request.args?.includes('/sys/fs/cgroup/memory.max')
          ? Promise.resolve({ exitCode: 1, signal: null, stdout: '', stderr: 'unreadable' })
          : fake.exec(request),
      project: 'default',
      canStart: () => true,
    });
    await driver.launch('image', 'pod');
    const request = parseApplyRequest({ memoryMax: { action: 'clear' } });
    if (!request.ok) throw new Error(request.error);
    const outcome = (await driver.apply('pod', request.value)).memoryMax;
    expect(outcome?.status).toBe('configured-only');
    if (outcome?.status === 'configured-only') expect(outcome.reason).toContain('unreadable');
  });

  it('continues after a refusal and never writes unsupported settings', async () => {
    const fake = new FakeLxd();
    const driver = createLxdDriver({ exec: fake.exec, project: 'default', canStart: () => true });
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
