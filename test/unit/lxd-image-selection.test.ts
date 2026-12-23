/** Explicit connections must never fall back to another image remote. */
import { expect, it } from 'vitest';
import { createLxdDriver } from '../../src/lxd-driver.js';
import type { Exec, ExecRequest } from '../../src/exec.js';

const identity = {
  environment: { certificate_fingerprint: 'cert', server_name: 'selected', server_pid: 1 },
  auth: 'trusted',
  auth_user_name: 'user',
};
/** Identity reads precede image lookups and must agree across transports. */
function identityResponse(request: ExecRequest) {
  const last = request.args?.at(-1);
  if (last === 'target:/1.0?project=chosen') return JSON.stringify(identity);
  if (last === 'http://lxd/1.0?project=chosen')
    return `HTTP/1.1 200 OK\r\n\r\n${JSON.stringify({ metadata: identity })}`;
  return undefined;
}

it('resolves a fingerprint prefix to the full fingerprint on the selected daemon', async () => {
  const calls: ExecRequest[] = [];
  const fingerprint = 'a'.repeat(64);
  const exec: Exec = (request) => {
    calls.push(request);
    const observed = identityResponse(request);
    if (observed !== undefined)
      return Promise.resolve({ exitCode: 0, signal: null, stdout: observed, stderr: '' });
    const path = request.args?.at(-1) ?? '';
    if (path.includes('/images/aliases/'))
      return Promise.resolve({
        exitCode: 22,
        signal: null,
        stdout: 'HTTP/1.1 404 Not Found\r\n\r\n{}',
        stderr: '',
      });
    // LXD 5.21 requires at least 12 lowercase hex digits for a fingerprint lookup.
    // https://github.com/canonical/lxd/blob/lxd-5.21.11/lxd/images.go#L127-L142
    if (path.includes('/images/aaaaaaaaaaaa?'))
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: `HTTP/1.1 200 OK\r\n\r\n${JSON.stringify({ metadata: { fingerprint } })}`,
        stderr: '',
      });
    if (path.endsWith('/instances?project=chosen'))
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: 'HTTP/1.1 200 OK\r\n\r\n{"type":"sync"}',
        stderr: '',
      });
    return Promise.resolve({ exitCode: 0, signal: null, stdout: '', stderr: '' });
  };
  const driver = createLxdDriver({
    exec,
    project: 'chosen',
    canStart: () => true,
    connection: { remote: 'target', endpoint: { kind: 'unix', socketPath: '/run/lxd/socket' } },
  });
  await driver.create('aaaaaaaaaaaa', 'pod');
  expect(calls.at(-1)?.stdin).toBe(
    JSON.stringify({ name: 'pod', source: { type: 'image', fingerprint } }),
  );
});

it('refuses image resolution when the selected client and endpoint disagree', async () => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    const identity = {
      environment: {
        certificate_fingerprint: 'cert',
        server_name: request.command === 'curl' ? 'other' : 'selected',
        server_pid: 1,
      },
      auth: 'trusted',
      auth_user_name: 'user',
    };
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout:
        request.command === 'curl'
          ? `HTTP/1.1 200 OK\r\n\r\n${JSON.stringify({ metadata: identity })}`
          : JSON.stringify(identity),
      stderr: '',
    });
  };
  const driver = createLxdDriver({
    exec,
    project: 'chosen',
    canStart: () => true,
    connection: { remote: 'target', endpoint: { kind: 'unix', socketPath: '/run/lxd/socket' } },
  });
  await expect(driver.create('base', 'pod')).rejects.toThrow('LXD identity mismatch');
  expect(calls.some((call) => call.args?.includes('init'))).toBe(false);
});

it.each([
  ['create', 'base'],
  ['launch', 'images/alpine'],
] as const)('refuses %s for missing alias %s', async (operation, image) => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    const observed = identityResponse(request);
    if (observed !== undefined)
      return Promise.resolve({ exitCode: 0, signal: null, stdout: observed, stderr: '' });
    const alias = request.args?.at(-1)?.includes('/images/aliases/');
    return Promise.resolve({
      exitCode: 22,
      signal: null,
      stdout: alias
        ? 'HTTP/1.1 404 Not Found\r\n\r\n{}'
        : 'HTTP/1.1 400 Bad Request\r\n\r\n{"error":"Image fingerprint prefix must contain 12 characters or more"}',
      stderr: '',
    });
  };
  const driver = createLxdDriver({
    exec,
    project: 'chosen',
    canStart: () => true,
    connection: { remote: 'target', endpoint: { kind: 'unix', socketPath: '/run/lxd/socket' } },
  });
  await expect(driver[operation](image, 'pod')).rejects.toMatchObject({
    name: 'LxdImageNotFoundError',
  });
  expect(calls).toHaveLength(3);
  expect(
    calls.every((call) => !call.args?.includes('init') && !call.args?.includes('launch')),
  ).toBe(true);
});

it.each(['create', 'launch'] as const)(
  'pins %s to the resolved image even when its fingerprint is also an alias',
  async (operation) => {
    const calls: ExecRequest[] = [];
    const fingerprint = 'a'.repeat(64);
    const exec: Exec = (request) => {
      calls.push(request);
      const observed = identityResponse(request);
      if (observed !== undefined)
        return Promise.resolve({ exitCode: 0, signal: null, stdout: observed, stderr: '' });
      const path = request.args?.at(-1);
      // A second alias lookup would select a different image.
      const target = path?.includes(`/aliases/${fingerprint}?`) ? 'b'.repeat(64) : fingerprint;
      const body = path?.includes('/aliases/')
        ? { metadata: { target } }
        : path?.endsWith('/instances?project=chosen')
          ? { type: 'async', operation: '/1.0/operations/create-pod' }
          : path?.includes('/operations/create-pod/wait?')
            ? { metadata: { status_code: 200 } }
            : { type: 'sync' };
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: request.command === 'curl' ? `HTTP/1.1 200 OK\r\n\r\n${JSON.stringify(body)}` : '',
        stderr: '',
      });
    };
    const driver = createLxdDriver({
      exec,
      project: 'chosen',
      canStart: () => true,
      connection: { remote: 'target', endpoint: { kind: 'unix', socketPath: '/run/lxd/socket' } },
    });
    await driver[operation]('images/alpine', 'pod', { config: { 'user.label': 'value' } });
    expect(calls[2]?.args?.at(-1)).toContain('/images/aliases/images%2Falpine?project=chosen');
    expect(calls.slice(3).map((call) => [call.command, call.args?.at(-1)])).toEqual([
      ['curl', 'http://lxd/1.0/instances?project=chosen'],
      ['curl', 'http://lxd/1.0/operations/create-pod/wait?project=chosen&timeout=45'],
      ...(operation === 'launch'
        ? [['curl', 'http://lxd/1.0/instances/pod/state?project=chosen']]
        : []),
    ]);
    expect(calls[3]?.args).toContain('POST');
    expect(calls[3]?.stdin).toBe(
      JSON.stringify({
        name: 'pod',
        config: { 'user.label': 'value' },
        source: { type: 'image', fingerprint },
      }),
    );
    if (operation === 'launch') {
      expect(calls[5]?.args).toContain('PUT');
      expect(calls[5]?.stdin).toBe('{"action":"start"}');
    }
  },
);
