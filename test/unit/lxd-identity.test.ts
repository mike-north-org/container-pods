/** Conditional writes must reach the same daemon and authenticated identity as lxc. */
import { expect, it } from 'vitest';
import { verifyLxdIdentity } from '../../src/lxd/identity.js';
import type { ExecRequest } from '../../src/exec.js';

it('queries the explicitly selected client remote during identity verification', async () => {
  const calls: ExecRequest[] = [];
  const identity = {
    environment: { certificate_fingerprint: 'fp', server_name: 'node' },
    auth: 'trusted',
    auth_user_name: 'user',
  };
  await verifyLxdIdentity(
    (request) => {
      calls.push(request);
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stderr: '',
        stdout:
          request.command === 'curl'
            ? 'HTTP/1.1 200 OK\r\n\r\n' + JSON.stringify({ metadata: identity })
            : JSON.stringify(identity),
      });
    },
    { baseUrl: 'https://example.test', curlArgs: [] },
    'p',
    'target',
  );
  expect(calls[0]?.args).toEqual(['LXC_ALIASES=1', 'lxc', 'query', '--', 'target:/1.0?project=p']);
});

it.each([true, false])('compares daemon PID for Unix %s', async (unix) => {
  const client = {
    environment: { certificate_fingerprint: 'fp', server_name: 'node', server_pid: 1 },
    auth: 'trusted',
    auth_user_name: 'user',
  };
  const server = { ...client, environment: { ...client.environment, server_pid: 2 } };
  const work = verifyLxdIdentity(
    (request) =>
      Promise.resolve({
        exitCode: 0,
        signal: null,
        stderr: '',
        stdout:
          request.command === 'curl'
            ? 'HTTP/1.1 200 OK\r\n\r\n' + JSON.stringify({ metadata: server })
            : JSON.stringify(client),
      }),
    {
      baseUrl: unix ? 'http://lxd' : 'https://example.test',
      curlArgs: unix ? ['--unix-socket', '/tmp/sock'] : [],
    },
    'p',
  );
  if (unix) await expect(work).rejects.toThrow('identity');
  else await expect(work).resolves.toEqual({ supportsCreateStart: false });
});

it.each(['certificate_fingerprint', 'server_name', 'auth', 'auth_user_name'])(
  'refuses a mismatch in %s',
  async (field) => {
    const identity = {
      environment: { certificate_fingerprint: 'fp', server_name: 'node' },
      auth: 'trusted',
      auth_user_name: 'user',
    };
    const remoteIdentity = structuredClone(identity);
    if (field === 'server_name' || field === 'certificate_fingerprint')
      remoteIdentity.environment[field] = 'other';
    else if (field === 'auth') remoteIdentity.auth = 'other';
    else remoteIdentity.auth_user_name = 'other';
    await expect(
      verifyLxdIdentity(
        (request) =>
          Promise.resolve({
            exitCode: 0,
            signal: null,
            stderr: '',
            stdout:
              request.command === 'curl'
                ? 'HTTP/1.1 200 OK\r\n\r\n' + JSON.stringify({ metadata: remoteIdentity })
                : JSON.stringify(identity),
          }),
        { baseUrl: 'http://lxd', curlArgs: [] },
        'p',
      ),
    ).rejects.toThrow('identity');
  },
);
