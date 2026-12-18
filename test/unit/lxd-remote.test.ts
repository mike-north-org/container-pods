/** Remote discovery must use the client's selected endpoint and suppress aliases. */
import { expect, it } from 'vitest';
import { resolveLxdRemote as resolveRemote } from '../../src/lxd/remote.js';
import type { Exec, ExecRequest } from '../../src/exec.js';

/** Ordinary remote fixtures have no proxy environment. */
function resolveLxdRemote(exec: Exec) {
  return resolveRemote((request) =>
    request.command === 'printenv' &&
    ['HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy'].includes(request.args?.[0] ?? '')
      ? Promise.resolve({ exitCode: 1, signal: null, stdout: '', stderr: '' })
      : exec(request),
  );
}

// A disposable public certificate provides a stable key for pinning assertions.
const certificate = `-----BEGIN CERTIFICATE-----
MIIBITCB1KADAgECAhRhP15g6vDOiiVP5tqFxvjua09ndjAFBgMrZXAwFzEVMBMG
A1UEAwwMZXhhbXBsZS50ZXN0MB4XDTI2MTIxODIxMzcxMFoXDTI2MTIxOTIxMzcx
MFowFzEVMBMGA1UEAwwMZXhhbXBsZS50ZXN0MCowBQYDK2VwAyEAIGTJwh2f4jjU
UYR5e0roO6Gj1l1zMHV0i74RhPc+xEKjMjAwMB0GA1UdDgQWBBQ1V5/XdDHUMqav
wUGbHpyaUBv0hzAPBgNVHRMBAf8EBTADAQH/MAUGAytlcANBAACw2yky54wa8LGj
fqr1sBO65fvNkYQ5vVPMegxH3LciXoPpSm1C6A6OlZGk28z8Nbm9x3AAa3R3Rwvf
jOER1g4=
-----END CERTIFICATE-----`;

const namedCertificate = `-----BEGIN CERTIFICATE-----
MIIBUDCCAQKgAwIBAgIUAJxxbMxBXLMGmMLZjUTesMj8Nr0wBQYDK2VwMB4xHDAa
BgNVBAMME3NlcnZlci5leGFtcGxlLnRlc3QwHhcNMjYxMjE4MjE0MDU0WhcNMjYx
MjE5MjE0MDU0WjAeMRwwGgYDVQQDDBNzZXJ2ZXIuZXhhbXBsZS50ZXN0MCowBQYD
K2VwAyEAIGTJwh2f4jjUUYR5e0roO6Gj1l1zMHV0i74RhPc+xEKjUjBQMB0GA1Ud
DgQWBBQ1V5/XdDHUMqavwUGbHpyaUBv0hzAPBgNVHRMBAf8EBTADAQH/MB4GA1Ud
EQQXMBWCE3NlcnZlci5leGFtcGxlLnRlc3QwBQYDK2VwA0EAW/lZCXeZRey2R5nJ
1LtbS5b9SM9d8+8jtFo7gqxYYF02+r+RK8CdkxMXI9I77FHIt78f+AIjPRYhE5Pj
LWPgBw==
-----END CERTIFICATE-----`;

it('retains the configured remote authority even when the certificate has a DNS name', async () => {
  const exec: Exec = (request) => {
    const args = request.args ?? [];
    const ok = (stdout: string) =>
      Promise.resolve({ exitCode: 0, signal: null, stdout, stderr: '' });
    if (request.command === 'which') return ok('/usr/bin/lxc\n');
    if (request.command === 'printenv') return ok('/client/config\n');
    if (request.command === 'cat') return ok(namedCertificate);
    if (args.includes('get-default')) return ok('server\n');
    return ok(JSON.stringify({ server: { Addr: 'https://192.0.2.1:8443', AuthType: 'tls' } }));
  };
  const remote = await resolveLxdRemote(exec);
  expect(remote.baseUrl).toBe('https://192.0.2.1:8443');
});

it('refuses an unexpanded LXD_CONF path', async () => {
  const exec: Exec = (request) => {
    const args = request.args ?? [];
    const ok = (stdout: string) =>
      Promise.resolve({ exitCode: 0, signal: null, stdout, stderr: '' });
    if (request.command === 'which') return ok('/usr/bin/lxc\n');
    if (request.command === 'readlink') return ok('/usr/bin/lxc\n');
    if (request.command === 'printenv') return ok('$HOME/config\n');
    if (args.includes('get-default')) return ok('server\n');
    return ok(JSON.stringify({ server: { Addr: 'https://example.test', AuthType: 'tls' } }));
  };
  await expect(resolveLxdRemote(exec)).rejects.toThrow('LXD_CONF');
});

it.each(['unix://', 'unix:///tmp/lxd.socket'])(
  'refuses LXD_CONF expansion for %s',
  async (addr) => {
    const exec: Exec = (request) =>
      Promise.resolve({
        exitCode: 0,
        signal: null,
        stderr: '',
        stdout:
          request.command === 'printenv'
            ? '$HOME/lxc\n'
            : request.args?.includes('get-default')
              ? 'local\n'
              : JSON.stringify({ local: { Addr: addr } }),
      });
    await expect(resolveRemote(exec)).rejects.toThrow('LXD_CONF');
  },
);

it.each([
  ['proxy:3128', '', true],
  ['proxy:3128', '192.0.2.1', false],
  ['', '', false],
])('follows the LXD proxy decision for an IP remote', async (proxy, bypass, refused) => {
  const exec: Exec = (request) => {
    const args = request.args ?? [];
    const ok = (stdout: string) =>
      Promise.resolve({ exitCode: 0, signal: null, stdout, stderr: '' });
    if (request.command === 'which' || request.command === 'readlink') return ok('/usr/bin/lxc\n');
    if (request.command === 'printenv') {
      const values: Record<string, string> = {
        LXD_CONF: '/config',
        HTTPS_PROXY: proxy,
        NO_PROXY: bypass,
        ALL_PROXY: 'ignored:3128',
      };
      return ok(values[args[0] ?? ''] ?? '');
    }
    if (request.command === 'cat') return ok(namedCertificate);
    if (args.includes('get-default')) return ok('server\n');
    return ok(JSON.stringify({ server: { Addr: 'https://192.0.2.1:8443', AuthType: 'tls' } }));
  };
  if (refused) await expect(resolveRemote(exec)).rejects.toThrow('proxy');
  else expect((await resolveRemote(exec)).baseUrl).toBe('https://192.0.2.1:8443');
});

it('pins the public key from the stored server certificate', async () => {
  const exec: Exec = (request) => {
    const args = request.args ?? [];
    const result = (stdout: string) =>
      Promise.resolve({ exitCode: 0, signal: null, stdout, stderr: '' });
    if (request.command === 'which') return result('/usr/bin/lxc\n');
    if (request.command === 'printenv') return result('/client/config\n');
    if (request.command === 'cat') return result(certificate);
    if (args.includes('get-default')) return result('server\n');
    return result(JSON.stringify({ server: { Addr: 'https://example.test', AuthType: 'tls' } }));
  };
  expect((await resolveLxdRemote(exec)).curlArgs).toContain(
    'sha256//j3eZn7QmfWGrDEv4Aj03+cMR5bZ0V5w0kSEJBliHglk=',
  );
});

it('resolves an explicit Unix socket from the default remote', async () => {
  const calls: ExecRequest[] = [];
  const exec: Exec = (request) => {
    calls.push(request);
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stderr: '',
      stdout: request.args?.includes('get-default')
        ? 'local\n'
        : JSON.stringify({ local: { Addr: 'unix:///tmp/lxd.socket', AuthType: '' } }),
    });
  };
  expect(await resolveLxdRemote(exec)).toEqual({
    baseUrl: 'http://lxd',
    curlArgs: ['--unix-socket', '/tmp/lxd.socket'],
  });
  expect(calls.map((call) => call.args)).toEqual([
    ['LXD_CONF'],
    ['LXC_ALIASES=1', 'lxc', 'remote', 'get-default'],
    ['LXC_ALIASES=1', 'lxc', 'remote', 'list', '--format', 'json'],
  ]);
});

it('refuses a missing default remote before issuing any HTTP request', async () => {
  const exec: Exec = (request) =>
    Promise.resolve({
      exitCode: 0,
      signal: null,
      stderr: '',
      stdout: request.args?.includes('get-default') ? 'missing\n' : '{}',
    });
  await expect(resolveLxdRemote(exec)).rejects.toThrow('remote');
});

it('rejects unsupported remote authentication before HTTP', async () => {
  const exec: Exec = (request) =>
    Promise.resolve({
      exitCode: 0,
      signal: null,
      stderr: '',
      stdout: request.args?.includes('get-default')
        ? 'identity\n'
        : JSON.stringify({ identity: { Addr: 'https://example.test', AuthType: 'oidc' } }),
    });
  await expect(resolveLxdRemote(exec)).rejects.toThrow('remote');
});

it.each(['unix://', 'unix:///tmp/lxd.socket'])(
  'rejects unsupported authentication for %s',
  async (addr) => {
    const exec: Exec = (request) =>
      Promise.resolve({
        exitCode: 0,
        signal: null,
        stderr: '',
        stdout: request.args?.includes('get-default')
          ? 'local\n'
          : JSON.stringify({ local: { Addr: addr, AuthType: 'oidc' } }),
      });
    await expect(resolveLxdRemote(exec)).rejects.toThrow('authentication');
  },
);

it.each([
  { Addr: 'unix:///tmp/lxd.socket', Protocol: 'simplestreams' },
  { Addr: 'unix:///tmp/lxd.socket', Public: true },
])('refuses a remote that cannot represent a private LXD instance server', async (remote) => {
  const exec: Exec = (request) =>
    Promise.resolve({
      exitCode: 0,
      signal: null,
      stderr: '',
      stdout: request.args?.includes('get-default') ? 'local\n' : JSON.stringify({ local: remote }),
    });
  await expect(resolveLxdRemote(exec)).rejects.toThrow('remote');
});

it('uses LXD_SOCKET ahead of other default paths', async () => {
  const exec: Exec = (request) => {
    const args = request.args ?? [];
    if (request.command === 'which' || request.command === 'readlink')
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '/usr/bin/lxc\n', stderr: '' });
    if (request.command === 'printenv') {
      if (args[0] === 'LXD_CONF')
        return Promise.resolve({ exitCode: 1, signal: null, stdout: '', stderr: '' });
      expect(args).toEqual(['LXD_SOCKET']);
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: '/tmp/custom.sock\n',
        stderr: '',
      });
    }
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: args.includes('get-default')
        ? 'local\n'
        : JSON.stringify({ local: { Addr: 'unix://' } }),
      stderr: '',
    });
  };
  expect((await resolveLxdRemote(exec)).curlArgs).toEqual(['--unix-socket', '/tmp/custom.sock']);
});

it('selects the snap user socket when the system socket is not writable', async () => {
  const exec: Exec = (request) => {
    const args = request.args ?? [];
    if (request.command === 'which')
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '/snap/bin/lxc\n', stderr: '' });
    if (request.command === 'printenv')
      return Promise.resolve({ exitCode: 1, signal: null, stdout: '', stderr: '' });
    if (request.command === 'test')
      return Promise.resolve({
        exitCode: args[1]?.includes('lxd-user') ? 0 : 1,
        signal: null,
        stdout: '',
        stderr: '',
      });
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: args.includes('get-default')
        ? 'local\n'
        : JSON.stringify({ local: { Addr: 'unix://' } }),
      stderr: '',
    });
  };
  expect((await resolveLxdRemote(exec)).curlArgs).toEqual([
    '--unix-socket',
    '/var/snap/lxd/common/lxd-user/unix.socket',
  ]);
});

it('refuses an unrecognized wrapper when implicit socket discovery is ambiguous', async () => {
  const exec: Exec = (request) => {
    const args = request.args ?? [];
    const ok = (stdout: string) =>
      Promise.resolve({ exitCode: 0, signal: null, stdout, stderr: '' });
    if (request.command === 'printenv' || request.command === 'test')
      return Promise.resolve({ exitCode: 1, signal: null, stdout: '', stderr: '' });
    if (request.command === 'which' || request.command === 'readlink')
      return ok('/usr/local/bin/lxc\n');
    if (args.includes('get-default')) return ok('local\n');
    return ok(JSON.stringify({ local: { Addr: 'unix://' } }));
  };
  await expect(resolveLxdRemote(exec)).rejects.toThrow('launcher');
});

it('refuses an ambiguous wrapper even if the snap socket is writable', async () => {
  const exec: Exec = (request) => {
    const args = request.args ?? [];
    const ok = (stdout: string) =>
      Promise.resolve({ exitCode: 0, signal: null, stdout, stderr: '' });
    if (request.command === 'printenv')
      return Promise.resolve({ exitCode: 1, signal: null, stdout: '', stderr: '' });
    if (request.command === 'which' || request.command === 'readlink')
      return ok('/usr/local/bin/lxc\n');
    if (request.command === 'test') return ok('');
    if (args.includes('get-default')) return ok('local\n');
    return ok(JSON.stringify({ local: { Addr: 'unix://' } }));
  };
  await expect(resolveLxdRemote(exec)).rejects.toThrow('launcher');
});

it('uses the client certificate, key and pinned server certificate for TLS', async () => {
  const exec: Exec = (request) => {
    const args = request.args ?? [];
    if (request.command === 'cat')
      return Promise.resolve({ exitCode: 0, signal: null, stdout: certificate, stderr: '' });
    if (request.command === 'which')
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '/usr/bin/lxc\n', stderr: '' });
    if (request.command === 'printenv')
      return Promise.resolve({
        exitCode: args[0] === 'LXD_CONF' ? 0 : 1,
        signal: null,
        stdout: args[0] === 'LXD_CONF' ? '/client/config\n' : '',
        stderr: '',
      });
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: args.includes('get-default')
        ? 'server\n'
        : JSON.stringify({ server: { Addr: 'https://example.test:8443', AuthType: 'tls' } }),
      stderr: '',
    });
  };
  expect(await resolveLxdRemote(exec)).toEqual({
    baseUrl: 'https://example.test:8443',
    curlArgs: [
      '--cert',
      '/client/config/client.crt',
      '--key',
      '/client/config/client.key',
      '--cacert',
      '/client/config/servercerts/server.crt',
      '--pinnedpubkey',
      'sha256//j3eZn7QmfWGrDEv4Aj03+cMR5bZ0V5w0kSEJBliHglk=',
    ],
  });
});

it('uses snap client configuration when lxc is the snap launcher', async () => {
  const exec: Exec = (request) => {
    const args = request.args ?? [];
    if (request.command === 'cat')
      return Promise.resolve({ exitCode: 0, signal: null, stdout: certificate, stderr: '' });
    if (request.command === 'which')
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '/snap/bin/lxc\n', stderr: '' });
    if (request.command === 'printenv')
      return Promise.resolve({
        exitCode: args[0] === 'HOME' ? 0 : 1,
        signal: null,
        stdout: args[0] === 'HOME' ? '/home/example\n' : '',
        stderr: '',
      });
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: args.includes('get-default')
        ? 'server\n'
        : JSON.stringify({ server: { Addr: 'https://example.test', AuthType: 'tls' } }),
      stderr: '',
    });
  };
  expect((await resolveLxdRemote(exec)).curlArgs).toContain(
    '/home/example/snap/lxd/common/config/client.crt',
  );
});

it('uses snap configuration even when LXD_CONF is inherited', async () => {
  const exec: Exec = (request) => {
    const args = request.args ?? [];
    if (request.command === 'cat')
      return Promise.resolve({ exitCode: 0, signal: null, stdout: certificate, stderr: '' });
    if (request.command === 'which')
      return Promise.resolve({ exitCode: 0, signal: null, stdout: '/snap/bin/lxc\n', stderr: '' });
    if (request.command === 'printenv')
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: args[0] === 'HOME' ? '/home/example\n' : '/wrong/config\n',
        stderr: '',
      });
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      stdout: args.includes('get-default')
        ? 'server\n'
        : JSON.stringify({ server: { Addr: 'https://example.test', AuthType: 'tls' } }),
      stderr: '',
    });
  };
  expect((await resolveLxdRemote(exec)).curlArgs).toContain(
    '/home/example/snap/lxd/common/config/client.crt',
  );
});

it('recognizes a symlink to the snap launcher', async () => {
  const exec: Exec = (request) => {
    const args = request.args ?? [];
    const ok = (stdout: string) =>
      Promise.resolve({ exitCode: 0, signal: null, stdout, stderr: '' });
    if (request.command === 'which') return ok('/usr/local/bin/lxc\n');
    if (request.command === 'readlink') return ok('/usr/bin/snap\n');
    if (request.command === 'printenv')
      return ok(args[0] === 'HOME' ? '/home/example\n' : '/wrong/config\n');
    if (request.command === 'cat') return ok(certificate);
    if (args.includes('get-default')) return ok('server\n');
    return ok(JSON.stringify({ server: { Addr: 'https://example.test', AuthType: 'tls' } }));
  };
  expect((await resolveLxdRemote(exec)).curlArgs).toContain(
    '/home/example/snap/lxd/common/config/client.crt',
  );
});

it.each([
  ['/custom/lxd', true, '/custom/lxd/unix.socket'],
  ['', true, '/var/snap/lxd/common/lxd/unix.socket'],
  ['', false, '/var/lib/lxd/unix.socket'],
])(
  'resolves the default socket with LXD_DIR %s and snap availability %s',
  async (dir, snap, socket) => {
    const exec: Exec = (request) => {
      const args = request.args ?? [];
      if (request.command === 'which' || request.command === 'readlink')
        return Promise.resolve({ exitCode: 0, signal: null, stdout: '/usr/bin/lxc\n', stderr: '' });
      if (request.command === 'printenv')
        return Promise.resolve({
          exitCode: args[0] === 'LXD_DIR' && dir ? 0 : 1,
          signal: null,
          stdout: args[0] === 'LXD_DIR' ? dir : '',
          stderr: '',
        });
      if (request.command === 'test')
        return Promise.resolve({ exitCode: snap ? 0 : 1, signal: null, stdout: '', stderr: '' });
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stdout: args.includes('get-default')
          ? 'local\n'
          : JSON.stringify({ local: { Addr: 'unix://' } }),
        stderr: '',
      });
    };
    expect((await resolveLxdRemote(exec)).curlArgs).toEqual(['--unix-socket', socket]);
  },
);
