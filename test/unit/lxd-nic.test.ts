/** Pinning preserves the selected NIC's observed configuration conditionally. */
import { expect, it } from 'vitest';
import { createLxdDriver, LxdConflictError } from '../../src/lxd-driver.js';
import type { Exec, ExecRequest } from '../../src/exec.js';

it('refuses a conditional write when the explicit endpoint has a different identity', async () => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    const identity = {
      auth: 'trusted',
      auth_user_name: 'user',
      environment: {
        server_name: request.command === 'curl' ? 'other' : 'node',
        server_pid: 42,
        certificate_fingerprint: 'fp',
      },
    };
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stderr: '',
      stdout:
        request.command === 'curl'
          ? `HTTP/1.1 200 OK\r\n\r\n${JSON.stringify({ metadata: identity })}`
          : JSON.stringify(identity),
    });
  };
  const driver = createLxdDriver({
    exec,
    project: 'p',
    connection: { remote: 'node', endpoint: { kind: 'unix', socketPath: '/run/lxd/socket' } },
    canStart: () => true,
  });
  await expect(
    driver.pinIPv4('pod', { device: 'uplink', address: '203.0.113.7' }),
  ).rejects.toMatchObject({
    outcome: 'not-applied',
    cause: { message: expect.stringContaining('identity mismatch') as string },
  });
  expect(calls).toHaveLength(2);
});

it('uses the supplied endpoint and verifies the alias before a conditional write', async () => {
  const calls: ExecRequest[] = [];
  let patched = false;
  const identity = {
    auth: 'trusted',
    auth_user_name: 'user',
    environment: {
      server_version: '5.21.11',
      server_clustered: false,
      server_name: 'node',
      server_pid: 42,
      certificate_fingerprint: 'fp',
    },
  };
  const exec: Exec = (request) => {
    calls.push(request);
    const args = request.args ?? [];
    const root = args.at(-1)?.includes('/1.0?');
    if (root)
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stderr: '',
        stdout:
          request.command === 'curl'
            ? `HTTP/1.1 200 OK\r\n\r\n${JSON.stringify({ metadata: identity })}`
            : JSON.stringify(identity),
      });
    if (args.includes('PATCH')) {
      patched = true;
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stderr: '',
        stdout: 'HTTP/1.1 200 OK\r\n\r\n{"type":"sync"}',
      });
    }
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stderr: '',
      stdout: `HTTP/1.1 200 OK\r\nETag: "v"\r\n\r\n${JSON.stringify({ metadata: { description: '', devices: {}, expanded_devices: { uplink: { type: 'nic', ...(patched ? { 'ipv4.address': '203.0.113.7' } : {}) } } } })}`,
    });
  };
  const driver = createLxdDriver({
    exec,
    project: 'p',
    connection: { remote: 'node', endpoint: { kind: 'unix', socketPath: '/run/lxd/socket' } },
    canStart: () => true,
  });
  await driver.pinIPv4('pod', { device: 'uplink', address: '203.0.113.7' });
  expect(calls.map((call) => call.command)).toEqual([
    'env',
    'curl',
    'curl',
    'curl',
    'curl',
    'curl',
  ]);
  expect(calls[0]?.args).toEqual(['LXC_ALIASES=1', 'lxc', 'query', '--', 'node:/1.0?project=p']);
  expect(calls.slice(1).every((call) => call.args?.includes('/run/lxd/socket'))).toBe(true);
  expect(patched).toBe(true);
});

/** Supply the serving daemon version to instance-focused fixtures. */
function withServerVersion(exec: Exec): Exec {
  return (request) => {
    if (request.command === 'printenv')
      return Promise.resolve({ exitCode: 1, signal: null, stdout: '', stderr: '' });
    const root = request.args?.at(-1)?.includes('/1.0?');
    if (!root) return exec(request);
    const identity = {
      auth: 'trusted',
      auth_user_name: 'user',
      environment: {
        server_version: '5.21.11',
        server_clustered: false,
        server_name: 'node',
        server_pid: 42,
        certificate_fingerprint: 'fp',
      },
    };
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stderr: '',
      stdout:
        request.command === 'curl'
          ? 'HTTP/1.1 200 OK\r\n\r\n' + JSON.stringify({ metadata: identity })
          : JSON.stringify(identity),
    });
  };
}

it('does not compose a NIC address echoed by the provider in an error', async () => {
  const address = '203.0.113.7';
  const exec: Exec = (request) => {
    const args = request.args ?? [];
    if (args.includes('get-default'))
      return Promise.resolve({ exitCode: 0, signal: null, stdout: 'local\n', stderr: '' });
    if (args.includes('remote'))
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify({ local: { Addr: 'unix:///tmp/lxd.socket' } }),
        stderr: '',
      });
    if (args.includes('PATCH'))
      return Promise.resolve({
        exitCode: 22,
        signal: null,
        stdout: `HTTP/1.1 500 Error\r\n\r\n${address}`,
        stderr: '',
      });
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout:
        'HTTP/1.1 200 OK\r\nETag: "v1"\r\n\r\n' +
        JSON.stringify({
          metadata: { description: '', devices: {}, expanded_devices: { uplink: { type: 'nic' } } },
        }),
      stderr: '',
    });
  };
  const driver = createLxdDriver({
    exec: withServerVersion(exec),
    project: 'p',
    canStart: () => true,
  });
  const error: unknown = await driver
    .pinIPv4('pod', { device: 'uplink', address })
    .catch((caught: unknown) => caught);
  expect(error).toMatchObject({ outcome: 'indeterminate' });
  expect(String(error)).not.toContain(address);
});

it.each([
  { type: 'nic', 'ipv4.address': '192.0.2.4' },
  { type: 'disk', 'ipv4.address': '203.0.113.7' },
])('refuses to report success when the expanded device differs after the write', async (after) => {
  let writes = 0;
  const exec: Exec = (request) => {
    const args = request.args ?? [];
    const ok = (stdout: string) =>
      Promise.resolve({ exitCode: 0, signal: null, stdout, stderr: '' });
    if (args.includes('get-default')) return ok('local\n');
    if (args.includes('remote'))
      return ok(JSON.stringify({ local: { Addr: 'unix:///tmp/lxd.socket' } }));
    if (args.includes('PATCH')) {
      writes++;
      return ok('HTTP/1.1 200 OK\r\n\r\n{"type":"sync"}');
    }
    return ok(
      'HTTP/1.1 200 OK\r\nETag: "v"\r\n\r\n' +
        JSON.stringify({
          metadata: {
            description: '',
            devices: {},
            expanded_devices: { uplink: writes ? after : { type: 'nic' } },
          },
        }),
    );
  };
  await expect(
    createLxdDriver({ exec: withServerVersion(exec), project: 'p', canStart: () => true }).pinIPv4(
      'pod',
      {
        device: 'uplink',
        address: '203.0.113.7',
      },
    ),
  ).rejects.toMatchObject({
    outcome: 'indeterminate',
    cause: { message: expect.stringContaining('Post-write NIC') as string },
  });
  expect(writes).toBe(1);
});

it('pins an inherited NIC named constructor', async () => {
  let body = '';
  const exec: Exec = (request) => {
    const args = request.args ?? [];
    const ok = (stdout: string) =>
      Promise.resolve({ exitCode: 0, signal: null, stdout, stderr: '' });
    if (args.includes('get-default')) return ok('local\n');
    if (args.includes('remote'))
      return ok(JSON.stringify({ local: { Addr: 'unix:///tmp/lxd.socket' } }));
    if (args.includes('PATCH')) {
      body = String(request.stdin);
      return ok('HTTP/1.1 200 OK\r\n\r\n{"type":"sync"}');
    }
    return ok(
      'HTTP/1.1 200 OK\r\nETag: "v"\r\n\r\n' +
        JSON.stringify({
          metadata: {
            description: '',
            devices: {},
            expanded_devices: {
              constructor: { type: 'nic', ...(body ? { 'ipv4.address': '203.0.113.7' } : {}) },
            },
          },
        }),
    );
  };
  await createLxdDriver({
    exec: withServerVersion(exec),
    project: 'p',
    canStart: () => true,
  }).pinIPv4('pod', {
    device: 'constructor',
    address: '203.0.113.7',
  });
  expect(JSON.parse(body) as unknown).toEqual({
    description: '',
    devices: { constructor: { type: 'nic', 'ipv4.address': '203.0.113.7' } },
  });
});

it.each([false, true])('conditionally pins a NIC with local ownership %s', async (local) => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    const args = request.args ?? [];
    const ok = (stdout: string) =>
      Promise.resolve({ exitCode: 0, signal: null, stdout, stderr: '' });
    if (args.includes('get-default')) return ok('local\n');
    if (args.includes('remote'))
      return ok(JSON.stringify({ local: { Addr: 'unix:///tmp/lxd.socket' } }));
    if (args.includes('PATCH')) return ok('HTTP/1.1 200 OK\r\n\r\n{"type":"sync"}');
    const nic = { type: 'nic', name: 'lan0' };
    return ok(
      'HTTP/1.1 200 OK\r\nETag: "v1"\r\n\r\n' +
        JSON.stringify({
          metadata: {
            description: 'existing description',
            devices: { other: { type: 'disk', path: '/data' }, ...(local ? { uplink: nic } : {}) },
            expanded_devices: {
              uplink: {
                ...nic,
                ...(calls.some((call) => call.args?.includes('PATCH'))
                  ? { 'ipv4.address': '203.0.113.7' }
                  : {}),
              },
            },
          },
        }),
    );
  };
  const driver = createLxdDriver({
    exec: withServerVersion(exec),
    project: 'project-a',
    canStart: () => true,
  });
  await driver.pinIPv4('ctr-1', { device: 'uplink', address: '203.0.113.7' });
  const patch = calls.find((call) => call.args?.includes('PATCH'));
  expect(patch?.args).toContain('If-Match: "v1"');
  expect(JSON.parse(String(patch?.stdin))).toEqual({
    description: 'existing description',
    devices: {
      other: { type: 'disk', path: '/data' },
      uplink: { type: 'nic', name: 'lan0', 'ipv4.address': '203.0.113.7' },
    },
  });
});

it.each([true, false])(
  'classifies a NIC version response with structured refusal=%s without retrying',
  async (structured) => {
    let writes = 0;
    let waits = 0;
    const exec: Exec = (request) => {
      const args = request.args ?? [];
      const ok = (stdout: string) =>
        Promise.resolve({ exitCode: 0, signal: null, stdout, stderr: '' });
      if (args.includes('get-default')) return ok('local\n');
      if (args.includes('remote'))
        return ok(JSON.stringify({ local: { Addr: 'unix:///tmp/lxd.socket' } }));
      if (args.includes('PATCH')) {
        writes++;
        return Promise.resolve({
          exitCode: 22,
          signal: null,
          stdout: `HTTP/1.1 412 Precondition Failed\r\n\r\n${structured ? '{"type":"error","error_code":412,"error":"precondition failed"}' : '{}'}`,
          stderr: '',
        });
      }
      if (args.some((arg) => arg.includes('/operations/'))) waits++;
      return ok(
        'HTTP/1.1 200 OK\r\nETag: "v1"\r\n\r\n' +
          JSON.stringify({
            metadata: {
              description: '',
              devices: {},
              expanded_devices: { uplink: { type: 'nic' } },
            },
          }),
      );
    };
    const driver = createLxdDriver({
      exec: withServerVersion(exec),
      project: 'project-a',
      canStart: () => true,
    });
    const error: unknown = await driver
      .pinIPv4('ctr-1', { device: 'uplink', address: '203.0.113.7' })
      .catch((caught: unknown) => caught);
    if (structured) expect(error).toBeInstanceOf(LxdConflictError);
    expect(error).toMatchObject({ outcome: structured ? 'failed' : 'indeterminate' });
    expect(writes).toBe(1);
    expect(waits).toBe(0);
  },
);

it('reports that a NIC write may have committed when the operation fails', async () => {
  let writes = 0;
  const exec: Exec = (request) => {
    const args = request.args ?? [];
    const ok = (stdout: string) =>
      Promise.resolve({ exitCode: 0, signal: null, stdout, stderr: '' });
    if (args.includes('get-default')) return ok('local\n');
    if (args.includes('remote'))
      return ok(JSON.stringify({ local: { Addr: 'unix:///tmp/lxd.socket' } }));
    if (args.includes('PATCH')) {
      writes++;
      return ok('HTTP/1.1 202 Accepted\r\n\r\n{"type":"async","operation":"/1.0/operations/a"}');
    }
    if (args.some((arg) => arg.includes('/operations/')))
      return ok('HTTP/1.1 200 OK\r\n\r\n{"metadata":{"status_code":400,"err":"failed"}}');
    return ok(
      'HTTP/1.1 200 OK\r\nETag: "v"\r\n\r\n' +
        JSON.stringify({
          metadata: {
            description: '',
            devices: {},
            expanded_devices: { uplink: { type: 'nic' } },
          },
        }),
    );
  };
  await expect(
    createLxdDriver({ exec: withServerVersion(exec), project: 'p', canStart: () => true }).pinIPv4(
      'pod',
      {
        device: 'uplink',
        address: '203.0.113.7',
      },
    ),
  ).rejects.toMatchObject({
    outcome: 'indeterminate',
    message: expect.stringContaining('failed') as string,
  });
  expect(writes).toBe(1);
});

it('preserves local NIC fields without copying inherited fields into an existing override', async () => {
  let body = '';
  const exec: Exec = (request) => {
    const args = request.args ?? [];
    const ok = (stdout: string) =>
      Promise.resolve({ exitCode: 0, signal: null, stdout, stderr: '' });
    if (args.includes('get-default')) return ok('local\n');
    if (args.includes('remote'))
      return ok(JSON.stringify({ local: { Addr: 'unix:///tmp/lxd.socket' } }));
    if (args.includes('PATCH')) {
      body = String(request.stdin);
      return ok('HTTP/1.1 200 OK\r\n\r\n{"type":"sync"}');
    }
    return ok(
      'HTTP/1.1 200 OK\r\nETag: "v1"\r\n\r\n' +
        JSON.stringify({
          metadata: {
            description: '',
            devices: { uplink: { type: 'nic', mtu: '1400' } },
            expanded_devices: {
              uplink: {
                type: 'nic',
                mtu: '1400',
                parent: 'inherited',
                ...(body ? { 'ipv4.address': '203.0.113.7' } : {}),
              },
            },
          },
        }),
    );
  };
  await createLxdDriver({
    exec: withServerVersion(exec),
    project: 'p',
    canStart: () => true,
  }).pinIPv4('pod', {
    device: 'uplink',
    address: '203.0.113.7',
  });
  expect(JSON.parse(body)).toEqual({
    description: '',
    devices: { uplink: { type: 'nic', mtu: '1400', 'ipv4.address': '203.0.113.7' } },
  });
});
