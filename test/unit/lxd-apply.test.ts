/** Apply reports only observed enforcement and preserves independent outcomes. */
import { describe, expect, it } from 'vitest';
import { createLxdDriver } from '../../src/lxd-driver.js';
import { MutationError } from '../../src/mutation-error.js';
import { isApplyResultForRequest, parseApplyRequest } from '../../src/settings.js';
import { FakeLxd } from '../support/fake-lxd.js';
import type { ParsedApplyRequest } from '../../src/settings.js';
import type { ExecRequest } from '../../src/exec.js';

/** Match the HTTP endpoint used for a single resolved LXD connection. */
function httpPath(request: ExecRequest): string | undefined {
  if (request.command !== 'curl') return undefined;
  const url = new URL(request.args?.at(-1) ?? '');
  return `${url.pathname}${url.search}`;
}

/** Return a synchronous LXD API envelope for an observation fixture. */
function httpResponse(metadata: unknown) {
  return {
    exitCode: 0,
    signal: null,
    stderr: '',
    stdout: `HTTP/1.1 200 OK\r\n\r\n${JSON.stringify({ metadata })}`,
  };
}

describe('LXD apply', () => {
  it.each(['', '/child', '/cpu.weight'])('refuses a shadow mount at payload%s', async (shadow) => {
    const fake = new FakeLxd('apply-test');
    fake.cpuMountShadow = shadow;
    fake.cpuWeight = '777';
    const driver = createLxdDriver({
      exec: fake.exec,
      project: 'apply-test',
      canStart: () => true,
    });
    await driver.launch('image', 'pod');
    const request = parseApplyRequest({ cpuWeight: { action: 'set', value: 500 } });
    if (!request.ok) throw new Error(request.error);
    await expect(driver.apply('pod', request.value)).resolves.toMatchObject({
      cpuWeight: { status: 'configured-only' },
    });
    expect(fake.cpuWeight).toBe('777');
  });
  it('leaves a nested matching cgroup unchanged after the persistent write', async () => {
    const fake = new FakeLxd('apply-test');
    fake.nestedCpuNamespace = true;
    fake.cpuWeight = '777';
    const driver = createLxdDriver({
      exec: fake.exec,
      project: 'apply-test',
      canStart: () => true,
    });
    await driver.launch('image', 'pod');
    const request = parseApplyRequest({ cpuWeight: { action: 'set', value: 500 } });
    if (!request.ok) throw new Error(request.error);
    await expect(driver.apply('pod', request.value)).resolves.toMatchObject({
      cpuWeight: { status: 'configured-only' },
    });
    expect(fake.cpuWeight).toBe('777');
  });
  it('checks the server version once for a memory apply', async () => {
    const fake = new FakeLxd('apply-test');
    let serverReads = 0;
    const driver = createLxdDriver({
      project: 'apply-test',
      canStart: () => true,
      exec: async (request) => {
        if (
          request.command === 'curl' &&
          request.args?.some((arg) => arg.endsWith('/1.0?project=apply-test'))
        )
          serverReads++;
        return fake.exec(request);
      },
    });
    await driver.launch('image', 'pod');
    const request = parseApplyRequest({ memoryMax: { action: 'set', value: 268435456 } });
    if (!request.ok) throw new Error(request.error);
    expect((await driver.apply('pod', request.value)).memoryMax?.status).toBe('enforced');
    // Identity comparison, version check, and architecture observation each read the server.
    expect(serverReads).toBe(3);
  });
  it('preserves a comment containing a Unicode line separator without inventing a layout directive', async () => {
    const fake = new FakeLxd('apply-test');
    const driver = createLxdDriver({
      exec: fake.exec,
      project: 'apply-test',
      canStart: () => true,
    });
    await driver.launch('image', 'pod');
    const raw = '# comment\u2028lxc.cgroup.dir.container = shared';
    await fake.exec({
      command: 'env',
      args: [
        'LXC_ALIASES=1',
        'lxc',
        '--project',
        'apply-test',
        'config',
        'set',
        'pod',
        `raw.lxc=${raw}`,
      ],
    });
    const request = parseApplyRequest({ cpuWeight: { action: 'set', value: 500 } });
    if (!request.ok) throw new Error(request.error);
    expect((await driver.apply('pod', request.value)).cpuWeight?.status).toBe('enforced');
    const result = await fake.exec({
      command: 'env',
      args: ['LXC_ALIASES=1', 'lxc', 'query', '/1.0/instances/pod?project=apply-test'],
    });
    expect(
      (JSON.parse(result.stdout) as { config: Record<string, string> }).config['raw.lxc'],
    ).toBe(`${raw}\nlxc.cgroup2.cpu.weight = 500`);
  });
  it('does not retry either setting after the combined write is refused', async () => {
    const fake = new FakeLxd('apply-test');
    fake.memoryRefusal = 'memory denied';
    let patches = 0;
    const driver = createLxdDriver({
      project: 'apply-test',
      canStart: () => true,
      exec: async (request) => {
        const response = await fake.exec(request);
        if (request.command === 'curl' && request.args?.includes('PATCH')) {
          patches++;
        }
        return response;
      },
    });
    await driver.launch('image', 'pod');
    const request = parseApplyRequest({
      cpuWeight: { action: 'set', value: 500 },
      memoryMax: { action: 'set', value: 268435456 },
    });
    if (!request.ok) throw new Error(request.error);
    await expect(driver.apply('pod', request.value)).rejects.toMatchObject({ outcome: 'failed' });
    expect(patches).toBe(1);
  });
  it('does not retry an unconfirmed combined write', async () => {
    const fake = new FakeLxd('apply-test');
    fake.memoryRefusal = 'memory denied';
    let patches = 0;
    const driver = createLxdDriver({
      project: 'apply-test',
      canStart: () => true,
      exec: async (request) => {
        if (request.command === 'curl' && request.args?.includes('PATCH') && ++patches === 1)
          return { exitCode: 1, signal: null, stdout: '', stderr: 'reply lost' };
        return fake.exec(request);
      },
    });
    await driver.launch('image', 'pod');
    const request = parseApplyRequest({
      cpuWeight: { action: 'set', value: 500 },
      memoryMax: { action: 'set', value: 268435456 },
    });
    if (!request.ok) throw new Error(request.error);
    await expect(driver.apply('pod', request.value)).rejects.toMatchObject({
      outcome: 'indeterminate',
      message: 'curl transport failed',
    });
    expect(patches).toBe(1);
  });
  it('uses the pinned profile for a combined memory clear after the default remote changes', async () => {
    const fake = new FakeLxd('apply-test');
    fake.profileMemory = '536870912';
    const driver = createLxdDriver({
      project: 'apply-test',
      canStart: () => true,
      exec: (request) => {
        if (
          request.command === 'env' &&
          request.args?.includes('/1.0/profiles/test-profile?project=apply-test')
        )
          return Promise.resolve({
            exitCode: 0,
            signal: null,
            stderr: '',
            stdout: '{"config":{}}',
          });
        return fake.exec(request);
      },
    });
    await driver.launch('image', 'pod');
    const request = parseApplyRequest({
      cpuWeight: { action: 'set', value: 500 },
      memoryMax: { action: 'clear' },
    });
    if (!request.ok) throw new Error(request.error);
    const result = await driver.apply('pod', request.value);
    expect(result.memoryMax?.status).toBe('unsupported');
    expect(fake.memoryWrites).toBe(0);
  });
  it.each([
    'lxc.cgroup.dir.container = shared/lxc.payload.apply-test_pod/child',
    'lxc.cgroup.dir.container.inner = child',
    'lxc.cgroup.relative = 1',
  ])('does not write a shared cgroup when layout is explicit: %s', async (line) => {
    const fake = new FakeLxd('apply-test');
    fake.cpuWeight = '777';
    const driver = createLxdDriver({
      exec: fake.exec,
      project: 'apply-test',
      canStart: () => true,
    });
    await driver.launch('image', 'pod');
    await fake.exec({
      command: 'env',
      args: [
        'LXC_ALIASES=1',
        'lxc',
        '--project',
        'apply-test',
        'config',
        'set',
        'pod',
        `raw.lxc=${line}`,
      ],
    });
    const request = parseApplyRequest({ cpuWeight: { action: 'set', value: 500 } });
    if (!request.ok) throw new Error(request.error);
    const result = (await driver.apply('pod', request.value)).cpuWeight;
    expect(result?.status).toBe('configured-only');
    if (result?.status === 'configured-only') expect(result.reason).toContain('layout');
    expect(fake.cpuWeight).toBe('777');
    expect(fake.cpuWeightWriteAttempts).toBe(0);
  });
  it('skips the live write for an expanded cgroup layout', async () => {
    const fake = new FakeLxd('apply-test');
    const driver = createLxdDriver({
      project: 'apply-test',
      canStart: () => true,
      exec: async (request) => {
        const response = await fake.exec(request);
        if (
          request.command === 'curl' &&
          request.args?.some((arg) => arg.endsWith('/1.0/instances/pod?project=apply-test')) &&
          !request.args.includes('PATCH')
        ) {
          const [headers, body] = response.stdout.split('\r\n\r\n');
          const envelope = JSON.parse(body ?? '') as {
            metadata: { expanded_config: Record<string, unknown> };
          };
          envelope.metadata.expanded_config['raw.lxc'] = 'lxc.cgroup.dir.container = shared/child';
          return { ...response, stdout: `${headers ?? ''}\r\n\r\n${JSON.stringify(envelope)}` };
        }
        return response;
      },
    });
    await driver.launch('image', 'pod');
    const request = parseApplyRequest({ cpuWeight: { action: 'set', value: 500 } });
    if (!request.ok) throw new Error(request.error);
    expect((await driver.apply('pod', request.value)).cpuWeight).toMatchObject({
      status: 'configured-only',
    });
    expect(fake.cpuWeightWriteAttempts).toBe(0);
  });
  it('does not write live weight when persistent read-back differs', async () => {
    const fake = new FakeLxd('apply-test');
    let reads = 0;
    const driver = createLxdDriver({
      project: 'apply-test',
      canStart: () => true,
      exec: async (request) => {
        const response = await fake.exec(request);
        if (
          request.command === 'curl' &&
          request.args?.some((arg) => arg.endsWith('/1.0/instances/pod?project=apply-test')) &&
          !request.args.includes('PATCH') &&
          ++reads === 2
        ) {
          const [headers, body] = response.stdout.split('\r\n\r\n');
          const envelope = JSON.parse(body ?? '') as {
            metadata: { config: Record<string, unknown> };
          };
          envelope.metadata.config['raw.lxc'] = 'provider-sentinel-42';
          return { ...response, stdout: `${headers ?? ''}\r\n\r\n${JSON.stringify(envelope)}` };
        }
        return response;
      },
    });
    await driver.launch('image', 'pod');
    const request = parseApplyRequest({ cpuWeight: { action: 'set', value: 500 } });
    if (!request.ok) throw new Error(request.error);
    await expect(driver.apply('pod', request.value)).rejects.toMatchObject({
      outcome: 'indeterminate',
      message: 'Persistent CPU weight read-back did not match',
      providerDiagnostic: 'provider-sentinel-42',
    });
    expect(fake.cpuWeight).toBe('100');
    expect(fake.cpuWeightWriteAttempts).toBe(0);
  });
  it('keeps a mismatched memory read-back in the diagnostic rather than the message', async () => {
    const fake = new FakeLxd('apply-test');
    let written = false;
    const driver = createLxdDriver({
      project: 'apply-test',
      canStart: () => true,
      exec: async (request) => {
        const response = await fake.exec(request);
        if (request.command === 'curl' && request.args?.includes('PATCH')) written = true;
        else if (
          written &&
          request.command === 'curl' &&
          request.args?.some((arg) => arg.endsWith('/1.0/instances/pod?project=apply-test'))
        ) {
          const [headers, body] = response.stdout.split('\r\n\r\n');
          const envelope = JSON.parse(body ?? '') as {
            metadata: { expanded_config: Record<string, unknown> };
          };
          envelope.metadata.expanded_config['limits.memory'] = 'provider-sentinel-42';
          return { ...response, stdout: `${headers ?? ''}\r\n\r\n${JSON.stringify(envelope)}` };
        }
        return response;
      },
    });
    await driver.launch('image', 'pod');
    const request = parseApplyRequest({ memoryMax: { action: 'set', value: 268435456 } });
    if (!request.ok) throw new Error(request.error);
    const failure: unknown = await driver
      .apply('pod', request.value)
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({
      outcome: 'indeterminate',
      message: 'Post-write memory configuration differs',
      providerDiagnostic: 'provider-sentinel-42',
    });
  });
  it('does not retry an unconfirmed combined update', async () => {
    const fake = new FakeLxd('apply-test');
    let writes = 0;
    const driver = createLxdDriver({
      project: 'apply-test',
      canStart: () => true,
      exec: (request) => {
        if (request.command === 'curl' && request.args?.includes('PATCH')) {
          writes++;
          return Promise.resolve({
            exitCode: 1,
            signal: null,
            stdout: '',
            stderr: 'connection lost',
          });
        }
        return fake.exec(request);
      },
    });
    await driver.launch('image', 'pod');
    const request = parseApplyRequest({
      cpuWeight: { action: 'set', value: 500 },
      memoryMax: { action: 'set', value: 268435456 },
    });
    if (!request.ok) throw new Error(request.error);
    await expect(driver.apply('pod', request.value)).rejects.toMatchObject({
      outcome: 'indeterminate',
    });
    expect(writes).toBe(1);
  });
  it('reports uncertainty without retrying when a combined write reply is lost', async () => {
    const fake = new FakeLxd('apply-test');
    let writes = 0;
    const driver = createLxdDriver({
      project: 'apply-test',
      canStart: () => true,
      exec: async (request) => {
        const response = await fake.exec(request);
        if (request.command === 'curl' && request.args?.includes('PATCH')) {
          writes++;
          return { ...response, exitCode: 1, stdout: '', stderr: 'connection lost' };
        }
        return response;
      },
    });
    await driver.launch('image', 'pod');
    const request = parseApplyRequest({
      cpuWeight: { action: 'set', value: 500 },
      memoryMax: { action: 'set', value: 268435456 },
    });
    if (!request.ok) throw new Error(request.error);
    await expect(driver.apply('pod', request.value)).rejects.toMatchObject({
      outcome: 'indeterminate',
    });
    expect(writes).toBe(1);
  });
  it.each([null, ''])('does not treat raw.lxc %s as confirmed removal', async (value) => {
    const fake = new FakeLxd('apply-test');
    fake.cpuWeight = '777';
    let reads = 0;
    const driver = createLxdDriver({
      project: 'apply-test',
      canStart: () => true,
      exec: async (request) => {
        const response = await fake.exec(request);
        if (
          request.command === 'curl' &&
          request.args?.some((arg) => arg.endsWith('/1.0/instances/pod?project=apply-test')) &&
          !request.args.includes('PATCH') &&
          ++reads === 2
        ) {
          const [headers, body] = response.stdout.split('\r\n\r\n');
          const envelope = JSON.parse(body ?? '') as {
            metadata: { config: Record<string, unknown> };
          };
          envelope.metadata.config['raw.lxc'] = value;
          return { ...response, stdout: `${headers ?? ''}\r\n\r\n${JSON.stringify(envelope)}` };
        }
        return response;
      },
    });
    await driver.launch('image', 'pod');
    const request = parseApplyRequest({ cpuWeight: { action: 'clear' } });
    if (!request.ok) throw new Error(request.error);
    await expect(driver.apply('pod', request.value)).rejects.toMatchObject({
      outcome: 'indeterminate',
    });
    expect(fake.cpuWeight).toBe('777');
    expect(fake.cpuWeightWriteAttempts).toBe(0);
  });
  it.each([
    'lxc.include = /some/config',
    'lxc.cgroup2.cpu.weight.nice = 5',
    'lxc.cgroup2.cpu.weight.future = 3',
    'lxc.net.0.script.up = /some/script',
    'lxc.init.cmd = /some/program',
  ])('refuses opaque CPU weight directive %s', async (line) => {
    const fake = new FakeLxd('apply-test');
    const driver = createLxdDriver({
      exec: fake.exec,
      project: 'apply-test',
      canStart: () => true,
    });
    await driver.launch('image', 'pod');
    await fake.exec({
      command: 'env',
      args: [
        'LXC_ALIASES=1',
        'lxc',
        '--project',
        'apply-test',
        'config',
        'set',
        'pod',
        `raw.lxc=${line}`,
      ],
    });
    const before = fake.writes;
    const request = parseApplyRequest({ cpuWeight: { action: 'set', value: 500 } });
    if (!request.ok) throw new Error(request.error);
    expect((await driver.apply('pod', request.value)).cpuWeight?.status).toBe('unsupported');
    expect(fake.writes).toBe(before);
  });
  it('reports a conflict without overwriting a concurrent raw LXC change', async () => {
    const fake = new FakeLxd('apply-test');
    let changed = false;
    const driver = createLxdDriver({
      project: 'apply-test',
      canStart: () => true,
      exec: async (request) => {
        const response = await fake.exec(request);
        if (
          !changed &&
          request.command === 'curl' &&
          request.args?.some((arg) => arg.endsWith('/1.0/instances/pod?project=apply-test')) &&
          !request.args.includes('PATCH')
        ) {
          changed = true;
          await fake.exec({
            command: 'env',
            args: [
              'LXC_ALIASES=1',
              'lxc',
              '--project',
              'apply-test',
              'config',
              'set',
              'pod',
              'raw.lxc=lxc.uts.name = concurrent',
            ],
          });
        }
        return response;
      },
    });
    await driver.launch('image', 'pod');
    const request = parseApplyRequest({ cpuWeight: { action: 'set', value: 500 } });
    if (!request.ok) throw new Error(request.error);
    expect((await driver.apply('pod', request.value)).cpuWeight?.status).toBe('conflict');
    const response = await fake.exec({
      command: 'env',
      args: ['LXC_ALIASES=1', 'lxc', 'query', '/1.0/instances/pod?project=apply-test'],
    });
    const instance = JSON.parse(response.stdout) as { config: Record<string, string> };
    expect(instance.config['raw.lxc']).toBe('lxc.uts.name = concurrent');
    expect(fake.cpuWeight).toBe('100');
  });
  it('refuses CPU weight for non-container instances without writing', async () => {
    const fake = new FakeLxd('apply-test');
    fake.instanceType = 'virtual-machine';
    const driver = createLxdDriver({
      project: 'apply-test',
      canStart: () => true,
      exec: fake.exec,
    });
    await driver.launch('image', 'pod');
    const before = fake.writes;
    const request = parseApplyRequest({ cpuWeight: { action: 'set', value: 500 } });
    if (!request.ok) throw new Error(request.error);
    const outcome = (await driver.apply('pod', request.value)).cpuWeight;
    expect(outcome?.status).toBe('unsupported');
    expect(fake.writes).toBe(before);
  });
  it('shares the initial instance read between CPU and memory settings', async () => {
    const fake = new FakeLxd('apply-test');
    let instanceReads = 0;
    let wrote = false;
    const driver = createLxdDriver({
      project: 'apply-test',
      canStart: () => true,
      exec: (request) => {
        if (request.command === 'curl' && request.args?.includes('PATCH')) wrote = true;
        if (
          !wrote &&
          request.args?.includes('/1.0/instances/pod?project=apply-test') &&
          !request.args.includes('--request')
        )
          instanceReads++;
        if (
          !wrote &&
          request.command === 'curl' &&
          request.args?.some((arg) => arg.endsWith('/1.0/instances/pod?project=apply-test')) &&
          !request.args.includes('PATCH')
        )
          instanceReads++;
        return fake.exec(request);
      },
    });
    await driver.launch('image', 'pod');
    const request = parseApplyRequest({
      cpuWeight: { action: 'set', value: 500 },
      memoryMax: { action: 'set', value: 268435456 },
    });
    if (!request.ok) throw new Error(request.error);
    const result = await driver.apply('pod', request.value);
    expect(result.cpuWeight?.status).toBe('enforced');
    expect(result.memoryMax?.status).toBe('enforced');
    expect(instanceReads).toBe(1);
  });
  it('enforces an exact CPU weight on a running container', async () => {
    const fake = new FakeLxd('apply-test');
    const driver = createLxdDriver({
      exec: fake.exec,
      project: 'apply-test',
      canStart: () => true,
    });
    await driver.launch('image', 'pod');
    const request = parseApplyRequest({ cpuWeight: { action: 'set', value: 500 } });
    if (!request.ok) throw new Error(request.error);
    expect((await driver.apply('pod', request.value)).cpuWeight?.status).toBe('enforced');
    expect(fake.cpuWeight).toBe('500');
    const response = await fake.exec({
      command: 'env',
      args: ['LXC_ALIASES=1', 'lxc', 'query', '/1.0/instances/pod?project=apply-test'],
    });
    const instance = JSON.parse(response.stdout) as { config: Record<string, string> };
    expect(instance.config['raw.lxc']).toBe('lxc.cgroup2.cpu.weight = 500');
  });
  it('does not write the host cgroup for an instance on another cluster member', async () => {
    const fake = new FakeLxd('apply-test');
    fake.instanceLocation = 'member-b';
    const driver = createLxdDriver({
      project: 'apply-test',
      canStart: () => true,
      exec: (request) =>
        request.command === 'curl' &&
        request.args?.some((arg) => arg.endsWith('/1.0?project=apply-test'))
          ? Promise.resolve({
              exitCode: 0,
              signal: null,
              stderr: '',
              stdout: `HTTP/1.1 200 OK\r\n\r\n${JSON.stringify({ metadata: { auth: 'trusted', auth_user_name: 'user', environment: { server_clustered: true, server_name: 'node', server_version: '5.21.11', server_pid: 42, certificate_fingerprint: 'fp', kernel_architecture: 'x86_64' } } })}`,
            })
          : fake.exec(request),
    });
    await driver.launch('image', 'pod');
    const request = parseApplyRequest({ cpuWeight: { action: 'set', value: 500 } });
    if (!request.ok) throw new Error(request.error);
    expect((await driver.apply('pod', request.value)).cpuWeight?.status).toBe('configured-only');
    expect(fake.cpuWeight).toBe('100');
  });
  it('writes persistent and live CPU weight even when the value is already set', async () => {
    const fake = new FakeLxd('apply-test');
    const driver = createLxdDriver({
      exec: fake.exec,
      project: 'apply-test',
      canStart: () => true,
    });
    await driver.launch('image', 'pod');
    const request = parseApplyRequest({ cpuWeight: { action: 'set', value: 500 } });
    if (!request.ok) throw new Error(request.error);
    expect((await driver.apply('pod', request.value)).cpuWeight?.status).toBe('enforced');
    const before = fake.writes;
    expect((await driver.apply('pod', request.value)).cpuWeight?.status).toBe('enforced');
    expect(fake.writes - before).toBe(2);
  });
  it('reports a lost live CPU write reply after the persistent write as indeterminate', async () => {
    const fake = new FakeLxd('apply-test');
    const driver = createLxdDriver({
      exec: (request) =>
        request.command === 'sh'
          ? Promise.reject(new Error('live reply lost'))
          : fake.exec(request),
      project: 'apply-test',
      canStart: () => true,
    });
    await driver.launch('image', 'pod');
    const request = parseApplyRequest({ cpuWeight: { action: 'set', value: 500 } });
    if (!request.ok) throw new Error(request.error);
    await expect(driver.apply('pod', request.value)).rejects.toMatchObject({
      outcome: 'indeterminate',
      message: 'Mutation failed',
      cause: { message: 'live reply lost' },
    });
  });
  it('retains the exact live write rejection even if it already has an outcome', async () => {
    const fake = new FakeLxd('apply-test');
    const cause = new MutationError('failed', 'older failure');
    const driver = createLxdDriver({
      project: 'apply-test',
      canStart: () => true,
      exec: (request) => (request.command === 'sh' ? Promise.reject(cause) : fake.exec(request)),
    });
    await driver.launch('image', 'pod');
    const request = parseApplyRequest({ cpuWeight: { action: 'set', value: 500 } });
    if (!request.ok) throw new Error(request.error);
    const error: unknown = await driver
      .apply('pod', request.value)
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ outcome: 'indeterminate', cause });
  });
  it.each(['', 'lxc.uts.name = example\n'])(
    'clears CPU weight while preserving other lines: %s',
    async (prefix) => {
      const fake = new FakeLxd('apply-test');
      const driver = createLxdDriver({
        exec: fake.exec,
        project: 'apply-test',
        canStart: () => true,
      });
      await driver.launch('image', 'pod');
      await fake.exec({
        command: 'env',
        args: [
          'LXC_ALIASES=1',
          'lxc',
          '--project',
          'apply-test',
          'config',
          'set',
          'pod',
          `raw.lxc=${prefix}lxc.cgroup2.cpu.weight = 500`,
        ],
      });
      const request = parseApplyRequest({ cpuWeight: { action: 'clear' } });
      if (!request.ok) throw new Error(request.error);
      expect((await driver.apply('pod', request.value)).cpuWeight?.status).toBe('enforced');
      expect(fake.cpuWeight).toBe('100');
      const response = await fake.exec({
        command: 'env',
        args: ['LXC_ALIASES=1', 'lxc', 'query', '/1.0/instances/pod?project=apply-test'],
      });
      const instance = JSON.parse(response.stdout) as { config: Record<string, string> };
      expect(instance.config['raw.lxc']).toBe(prefix || undefined);
    },
  );
  it.each(['write'])('reports unobserved live CPU weight on %s', async (fault) => {
    const fake = new FakeLxd('apply-test');
    if (fault === 'write') fake.cpuWeightWriteRefusal = 'denied';
    const driver = createLxdDriver({
      exec: fake.exec,
      project: 'apply-test',
      canStart: () => true,
    });
    await driver.launch('image', 'pod');
    const request = parseApplyRequest({ cpuWeight: { action: 'set', value: 500 } });
    if (!request.ok) throw new Error(request.error);
    await expect(driver.apply('pod', request.value)).rejects.toMatchObject({
      outcome: 'indeterminate',
    });
    expect(fake.cpuWeight).toBe('100');
  });
  it.each([0, 10001])('rejects CPU weight %i without writes', async (value) => {
    const fake = new FakeLxd('apply-test');
    const driver = createLxdDriver({
      exec: fake.exec,
      project: 'apply-test',
      canStart: () => true,
    });
    await driver.launch('image', 'pod');
    const before = fake.writes;
    const request = parseApplyRequest({ cpuWeight: { action: 'set', value } });
    if (!request.ok) throw new Error(request.error);
    expect((await driver.apply('pod', request.value)).cpuWeight?.status).toBe('unsupported');
    expect(fake.writes).toBe(before);
  });
  it.each([1, 10000])('accepts CPU weight boundary %i exactly', async (value) => {
    const fake = new FakeLxd('apply-test');
    const driver = createLxdDriver({
      exec: fake.exec,
      project: 'apply-test',
      canStart: () => true,
    });
    await driver.launch('image', 'pod');
    const request = parseApplyRequest({ cpuWeight: { action: 'set', value } });
    if (!request.ok) throw new Error(request.error);
    expect((await driver.apply('pod', request.value)).cpuWeight?.status).toBe('enforced');
    expect(fake.cpuWeight).toBe(String(value));
  });
  it('refuses CPU weight when a profile supplies raw LXC configuration', async () => {
    const fake = new FakeLxd('apply-test');
    fake.profileRawLxc = 'lxc.uts.name = example';
    const driver = createLxdDriver({
      exec: fake.exec,
      project: 'apply-test',
      canStart: () => true,
    });
    await driver.launch('image', 'pod');
    const before = fake.writes;
    const request = parseApplyRequest({ cpuWeight: { action: 'set', value: 500 } });
    if (!request.ok) throw new Error(request.error);
    const outcome = (await driver.apply('pod', request.value)).cpuWeight;
    expect(outcome?.status).toBe('unsupported');
    if (outcome?.status === 'unsupported') expect(outcome.reason).toContain('profile');
    expect(fake.writes).toBe(before);
  });
  it('treats an explicitly present empty profile raw LXC value as supplied', async () => {
    const fake = new FakeLxd('apply-test');
    fake.profileRawLxc = '';
    const driver = createLxdDriver({
      exec: fake.exec,
      project: 'apply-test',
      canStart: () => true,
    });
    await driver.launch('image', 'pod');
    const before = fake.writes;
    const request = parseApplyRequest({ cpuWeight: { action: 'set', value: 500 } });
    if (!request.ok) throw new Error(request.error);
    expect((await driver.apply('pod', request.value)).cpuWeight?.status).toBe('unsupported');
    expect(fake.writes).toBe(before);
  });
  it('refuses a profile CPU weight even when local raw LXC overrides it', async () => {
    const fake = new FakeLxd('apply-test');
    fake.profileRawLxc = 'lxc.cgroup2.cpu.weight = 700';
    const driver = createLxdDriver({
      exec: fake.exec,
      project: 'apply-test',
      canStart: () => true,
    });
    await driver.launch('image', 'pod');
    await fake.exec({
      command: 'env',
      args: [
        'LXC_ALIASES=1',
        'lxc',
        '--project',
        'apply-test',
        'config',
        'set',
        'pod',
        'raw.lxc=lxc.uts.name = local',
      ],
    });
    const before = fake.writes;
    const request = parseApplyRequest({ cpuWeight: { action: 'clear' } });
    if (!request.ok) throw new Error(request.error);
    const outcome = (await driver.apply('pod', request.value)).cpuWeight;
    expect(outcome?.status).toBe('unsupported');
    if (outcome?.status === 'unsupported') expect(outcome.reason).toContain('profile');
    expect(fake.writes).toBe(before);
  });
  it('refuses CPU weight in a project blocking low-level container settings', async () => {
    const fake = new FakeLxd('apply-test');
    fake.restricted = true;
    const driver = createLxdDriver({
      exec: fake.exec,
      project: 'apply-test',
      canStart: () => true,
    });
    await driver.launch('image', 'pod');
    const before = fake.writes;
    const request = parseApplyRequest({ cpuWeight: { action: 'set', value: 500 } });
    if (!request.ok) throw new Error(request.error);
    const outcome = (await driver.apply('pod', request.value)).cpuWeight;
    expect(outcome?.status).toBe('unsupported');
    if (outcome?.status === 'unsupported') expect(outcome.reason).toContain('restricted');
    expect(fake.writes).toBe(before);
  });
  it('allows CPU weight in a restricted project that permits low-level container settings', async () => {
    const fake = new FakeLxd('apply-test');
    fake.restricted = true;
    fake.allowLowLevel = true;
    const driver = createLxdDriver({
      exec: fake.exec,
      project: 'apply-test',
      canStart: () => true,
    });
    await driver.launch('image', 'pod');
    const request = parseApplyRequest({ cpuWeight: { action: 'set', value: 500 } });
    if (!request.ok) throw new Error(request.error);
    expect((await driver.apply('pod', request.value)).cpuWeight?.status).toBe('enforced');
  });
  it('refuses CPU weight when an expanded CPU priority is configured', async () => {
    const fake = new FakeLxd('apply-test');
    const driver = createLxdDriver({
      exec: fake.exec,
      project: 'apply-test',
      canStart: () => true,
    });
    await driver.launch('image', 'pod');
    await fake.exec({
      command: 'env',
      args: [
        'LXC_ALIASES=1',
        'lxc',
        '--project',
        'apply-test',
        'config',
        'set',
        'pod',
        'limits.cpu.priority=5',
      ],
    });
    const before = fake.writes;
    const request = parseApplyRequest({ cpuWeight: { action: 'set', value: 500 } });
    if (!request.ok) throw new Error(request.error);
    const outcome = (await driver.apply('pod', request.value)).cpuWeight;
    expect(outcome?.status).toBe('unsupported');
    if (outcome?.status === 'unsupported') expect(outcome.reason).toContain('limits.cpu.priority');
    expect(fake.writes).toBe(before);
  });
  it('reports a refused persistent CPU weight write as failed', async () => {
    const fake = new FakeLxd('apply-test');
    fake.rawLxcRefusal = 'write denied';
    const driver = createLxdDriver({
      exec: fake.exec,
      project: 'apply-test',
      canStart: () => true,
    });
    await driver.launch('image', 'pod');
    const request = parseApplyRequest({ cpuWeight: { action: 'set', value: 500 } });
    if (!request.ok) throw new Error(request.error);
    await expect(driver.apply('pod', request.value)).rejects.toMatchObject({
      outcome: 'failed',
      message: 'LXD write failed',
      providerDiagnostic: expect.stringContaining('write denied') as string,
    });
  });
  it('reports both settings failed when the combined CPU configuration is refused', async () => {
    const fake = new FakeLxd('apply-test');
    fake.rawLxcRefusal = 'CPU configuration denied';
    const driver = createLxdDriver({
      exec: fake.exec,
      project: 'apply-test',
      canStart: () => true,
    });
    await driver.launch('image', 'pod');
    const request = parseApplyRequest({
      cpuWeight: { action: 'set', value: 500 },
      memoryMax: { action: 'set', value: 268435456 },
    });
    if (!request.ok) throw new Error(request.error);
    await expect(driver.apply('pod', request.value)).rejects.toMatchObject({ outcome: 'failed' });
  });
  it('persists a replacement while preserving unrelated raw LXC lines on a stopped container', async () => {
    const fake = new FakeLxd('apply-test');
    const driver = createLxdDriver({
      exec: fake.exec,
      project: 'apply-test',
      canStart: () => true,
    });
    await driver.create('image', 'pod');
    await fake.exec({
      command: 'env',
      args: [
        'LXC_ALIASES=1',
        'lxc',
        '--project',
        'apply-test',
        'config',
        'set',
        'pod',
        'raw.lxc=lxc.uts.name = example\nlxc.cgroup2.cpu.weight = 42\nlxc.mount.auto = proc:mixed',
      ],
    });
    const request = parseApplyRequest({ cpuWeight: { action: 'set', value: 500 } });
    if (!request.ok) throw new Error(request.error);
    const outcome = (await driver.apply('pod', request.value)).cpuWeight;
    expect(outcome?.status).toBe('configured-only');
    const response = await fake.exec({
      command: 'env',
      args: ['LXC_ALIASES=1', 'lxc', 'query', '/1.0/instances/pod?project=apply-test'],
    });
    const instance = JSON.parse(response.stdout) as { config: Record<string, string> };
    expect(instance.config['raw.lxc']).toBe(
      'lxc.uts.name = example\nlxc.cgroup2.cpu.weight = 500\nlxc.mount.auto = proc:mixed',
    );
  });
  it('does not enforce a changed observation equal to the member total', async () => {
    const fake = new FakeLxd('apply-test');
    let reads = 0;
    const driver = createLxdDriver({
      project: 'apply-test',
      canStart: () => true,
      exec: async (request) => {
        const result = await fake.exec(request);
        if (httpPath(request) === '/1.0/instances/pod/state?project=apply-test' && reads++ === 0)
          return httpResponse({ status: 'Running', memory: { total: 134217728 } });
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
        if (httpPath(request) === '/1.0/instances/pod/state?project=apply-test' && reads++ === 0)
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
    fake.instanceLocation = 'member-b';
    const reads: string[] = [];
    const driver = createLxdDriver({
      project: 'apply-test',
      canStart: () => true,
      exec: async (request) => {
        const path = httpPath(request);
        if (path) reads.push(path);
        if (
          path === '/1.0?project=apply-test' ||
          path === '/1.0?project=apply-test&target=member-b'
        )
          return httpResponse({
            auth: 'trusted',
            auth_user_name: 'user',
            environment: {
              server_clustered: true,
              server_version: '5.21.11',
              kernel_architecture: 'x86_64',
              server_name: 'node',
              server_pid: 42,
              certificate_fingerprint: 'fp',
            },
          });
        if (path === '/1.0/resources?project=apply-test&target=member-b')
          return httpResponse({ memory: { total: 134217728 } });
        return fake.exec(request);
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

  it.each([false, true])(
    'fails before writing when clustered placement is unavailable (CPU: %s)',
    async (includeCpu) => {
      const fake = new FakeLxd('apply-test');
      const driver = createLxdDriver({
        project: 'apply-test',
        canStart: () => true,
        exec: (request) =>
          httpPath(request) === '/1.0?project=apply-test'
            ? Promise.resolve({
                exitCode: 0,
                signal: null,
                stdout:
                  'HTTP/1.1 200 OK\r\n\r\n{"metadata":{"auth":"trusted","auth_user_name":"user","environment":{"server_version":"5.21.11","server_clustered":true,"server_name":"node","server_pid":42,"certificate_fingerprint":"fp"}}}',
                stderr: '',
              })
            : fake.exec(request),
      });
      await driver.launch('image', 'pod');
      const before = fake.writes;
      const request = parseApplyRequest({
        memoryMax: { action: 'set', value: 268435456 },
        ...(includeCpu ? { cpuWeight: { action: 'set', value: 500 } } : {}),
      });
      if (!request.ok) throw new Error(request.error);
      await expect(driver.apply('pod', request.value)).rejects.toMatchObject({
        outcome: 'not-applied',
      });
      expect(fake.writes).toBe(before);
    },
  );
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
    fake.instanceLocation = 'member-b';
    const driver = createLxdDriver({
      project: 'apply-test',
      canStart: () => true,
      exec: async (request) => {
        const path = httpPath(request);
        if (path === '/1.0?project=apply-test')
          return httpResponse({
            auth: 'trusted',
            auth_user_name: 'user',
            environment: {
              server_clustered: true,
              server_version: '5.21.11',
              kernel_architecture: 'x86_64',
              server_name: 'node',
              server_pid: 42,
              certificate_fingerprint: 'fp',
            },
          });
        if (path === '/1.0?project=apply-test&target=member-b')
          return httpResponse({
            environment: {
              server_version: '5.21.11',
              server_clustered: true,
              kernel_architecture: 'aarch64',
            },
          });
        return fake.exec(request);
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
    const bodies: unknown[] = [];
    let commands = 0;
    const driver = createLxdDriver({
      project: 'apply-test',
      canStart: () => true,
      exec: (request) => {
        commands++;
        if (request.args?.includes('PATCH') || request.args?.includes('set'))
          writes.push(request.args);
        if (request.args?.includes('PATCH'))
          bodies.push(JSON.parse(String(request.stdin)) as unknown);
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
    expect(bodies).toEqual([
      { config: { 'limits.memory': '268435456' }, description: 'existing description' },
      { config: { 'limits.memory': '' }, description: 'existing description' },
    ]);
    expect(writes).toHaveLength(2);
    for (const args of writes) {
      expect(args).toContain('http://lxd/1.0/instances/pod?project=apply-test');
      expect(args.some((arg) => arg.startsWith('If-Match: '))).toBe(true);
    }
    const before = writes.length;
    const beforeCommands = commands;
    const unsupported = parseApplyRequest({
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
        if (httpPath(request) === '/1.0/instances/pod/state?project=apply-test')
          return httpResponse({ status: 'Running', memory: { total: 123 } });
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
      expect(result.memoryMax.providerDiagnostic).toContain('123');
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
    fake.instanceType = type;
    fake.memoryEnforcement = enforce;
    const driver = createLxdDriver({
      exec: fake.exec,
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
  it.each(['live write refused', 'live reply lost'])(
    'keeps the confirmed memory outcome when the CPU weight step fails: %s',
    async (fault) => {
      const fake = new FakeLxd('apply-test');
      if (fault === 'live write refused') fake.cpuWeightWriteRefusal = 'denied';
      const driver = createLxdDriver({
        exec: (request) =>
          fault === 'live reply lost' && request.command === 'sh'
            ? Promise.reject(new Error('live reply lost'))
            : fake.exec(request),
        project: 'apply-test',
        canStart: () => true,
      });
      await driver.launch('image', 'pod');
      const request = parseApplyRequest({
        memoryMax: { action: 'set', value: 268435456 },
        cpuWeight: { action: 'set', value: 500 },
      });
      if (!request.ok) throw new Error(request.error);
      const result = await driver.apply('pod', request.value);
      expect(result.memoryMax?.status).toBe('enforced');
      expect(result.cpuWeight).toMatchObject({
        status: 'failed',
        error: 'CPU weight update failed',
        providerDiagnostic: fault === 'live reply lost' ? fault : 'denied',
      });
      expect(isApplyResultForRequest(result, request.value)).toBe(true);
    },
  );
  it('still rejects a failed CPU weight step when memory was not written', async () => {
    const fake = new FakeLxd('apply-test');
    fake.cpuWeightWriteRefusal = 'denied';
    const driver = createLxdDriver({
      exec: fake.exec,
      project: 'apply-test',
      canStart: () => true,
    });
    await driver.launch('image', 'pod');
    const request = parseApplyRequest({
      memoryMax: { action: 'set', value: 1 },
      cpuWeight: { action: 'set', value: 500 },
    });
    if (!request.ok) throw new Error(request.error);
    await expect(driver.apply('pod', request.value)).rejects.toMatchObject({
      outcome: 'indeterminate',
    });
    expect(fake.memoryWrites).toBe(0);
  });
  it.each([0, 268435457])('does not write a memory limit of %i bytes', async (value) => {
    const fake = new FakeLxd('apply-test');
    const driver = createLxdDriver({
      exec: fake.exec,
      project: 'apply-test',
      canStart: () => true,
    });
    await driver.launch('image', 'pod');
    const beforeWrites = fake.writes;
    const request = parseApplyRequest({ memoryMax: { action: 'set', value } });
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
    await expect(driver.apply('pod', {} as ParsedApplyRequest)).rejects.toMatchObject({
      outcome: 'not-applied',
      cause: expect.any(TypeError) as TypeError,
    });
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
    if (outcome?.status === 'configured-only') {
      expect(outcome.reason).not.toContain('123');
      expect(outcome.providerDiagnostic).toContain('123');
    }
    await driver.pause('pod');
    expect((await driver.apply('pod', request.value)).memoryMax?.status).toBe('configured-only');
  });

  it('reports an unreadable effective value without claiming enforcement', async () => {
    const fake = new FakeLxd('apply-test');
    const driver = createLxdDriver({
      exec: (request) =>
        httpPath(request) === '/1.0/instances/pod/state?project=apply-test'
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
    if (outcome?.status === 'configured-only')
      expect(outcome).toMatchObject({
        reason: 'Cannot observe memory.max',
        providerDiagnostic: 'unreadable',
      });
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
    await expect(driver.apply('pod', request.value)).rejects.toMatchObject({
      outcome: 'failed',
      message: 'LXD write failed',
      providerDiagnostic: expect.stringContaining('denied') as string,
    });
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
