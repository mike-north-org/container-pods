/** Conditional writes must reach the same daemon and authenticated identity as lxc. */
import { expect, it } from 'vitest';
import { verifyLxdIdentity } from '../../src/lxd/identity.js';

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
