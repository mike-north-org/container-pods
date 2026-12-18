/** Resolve the lxc client's selected server for requests that require HTTP headers. */
import type { Exec } from '../exec.js';
import { posix } from 'node:path';
import { createHash, X509Certificate } from 'node:crypto';

/** Arguments shared by every request to one resolved remote. */
export interface LxdRemote {
  readonly baseUrl: string;
  readonly curlArgs: readonly string[];
}

/** Discover a remote through lxc so aliases cannot redirect discovery. */
export async function resolveLxdRemote(exec: Exec): Promise<LxdRemote> {
  async function lxc(args: readonly string[]): Promise<string> {
    const result = await exec({ command: 'env', args: ['LXC_ALIASES=1', 'lxc', ...args] });
    if (result.exitCode !== 0) throw new Error(`Cannot resolve LXD remote: ${result.stderr}`);
    return result.stdout;
  }
  async function isSnapLxc(): Promise<boolean> {
    const executable = await exec({ command: 'which', args: ['lxc'] });
    if (executable.exitCode !== 0) throw new Error('Cannot resolve lxc executable');
    const executablePath = executable.stdout.trim();
    const resolved = await exec({ command: 'readlink', args: ['-f', executablePath] });
    if (resolved.exitCode !== 0) throw new Error('Cannot resolve lxc executable');
    return executablePath === '/snap/bin/lxc' || resolved.stdout.trim() === '/usr/bin/snap';
  }
  const name = (await lxc(['remote', 'get-default'])).trim();
  const list: unknown = JSON.parse(await lxc(['remote', 'list', '--format', 'json']));
  // The JSON form is the client's remotes map, not the rendered table rows.
  // https://github.com/canonical/lxd/blob/main/lxc/remote.go
  if (!name || typeof list !== 'object' || list === null || Array.isArray(list))
    throw new Error('Invalid LXD remote list');
  const remote: unknown = Object.hasOwn(list, name)
    ? (list as Record<string, unknown>)[name]
    : undefined;
  if (typeof remote !== 'object' || remote === null || !('Addr' in remote))
    throw new Error('Cannot resolve LXD remote');
  // An explicitly configured authentication method must be understood on every transport.
  if ('AuthType' in remote && remote.AuthType !== '' && remote.AuthType !== 'tls')
    throw new Error('Unsupported LXD remote authentication');
  // lxc refuses public and non-LXD remotes for instance operations.
  // https://github.com/canonical/lxd/blob/main/lxc/config/remote.go#L145-L155
  if (
    ('Public' in remote && remote.Public !== false) ||
    ('Protocol' in remote && remote.Protocol !== '' && remote.Protocol !== 'lxd')
  )
    throw new Error('Unsupported LXD remote');
  if (remote.Addr === 'unix://') {
    // The client checks LXD_SOCKET, LXD_DIR, then whether the snap socket is writable.
    // https://github.com/canonical/lxd/blob/main/client/connection.go
    const socketEnv = await exec({ command: 'printenv', args: ['LXD_SOCKET'] });
    if (socketEnv.exitCode !== 0 && socketEnv.exitCode !== 1)
      throw new Error('Cannot resolve LXD_SOCKET');
    const socket = socketEnv.exitCode === 0 ? socketEnv.stdout.replace(/\n$/, '') : '';
    if (socket) return { baseUrl: 'http://lxd', curlArgs: ['--unix-socket', socket] };
    const env = await exec({ command: 'printenv', args: ['LXD_DIR'] });
    if (env.exitCode !== 0 && env.exitCode !== 1) throw new Error('Cannot resolve LXD_DIR');
    const dir = env.exitCode === 0 ? env.stdout.replace(/\n$/, '') : '';
    if (dir)
      return { baseUrl: 'http://lxd', curlArgs: ['--unix-socket', posix.join(dir, 'unix.socket')] };
    const snap = '/var/snap/lxd/common/lxd/unix.socket';
    const exists = await exec({ command: 'test', args: ['-w', snap] });
    if (exists.exitCode !== 0 && exists.exitCode !== 1)
      throw new Error('Cannot inspect LXD socket');
    if (exists.exitCode === 1) {
      if (await isSnapLxc()) {
        const userSocket = '/var/snap/lxd/common/lxd-user/unix.socket';
        const writable = await exec({ command: 'test', args: ['-w', userSocket] });
        if (writable.exitCode !== 0 && writable.exitCode !== 1)
          throw new Error('Cannot inspect LXD socket');
        if (writable.exitCode === 0)
          return { baseUrl: 'http://lxd', curlArgs: ['--unix-socket', userSocket] };
        return { baseUrl: 'http://lxd', curlArgs: ['--unix-socket', snap] };
      }
    }
    return {
      baseUrl: 'http://lxd',
      curlArgs: ['--unix-socket', exists.exitCode === 0 ? snap : '/var/lib/lxd/unix.socket'],
    };
  }
  if (typeof remote.Addr === 'string' && remote.Addr.startsWith('unix:///')) {
    const socket = remote.Addr.slice('unix://'.length);
    return { baseUrl: 'http://lxd', curlArgs: ['--unix-socket', socket] };
  }
  if (typeof remote.Addr === 'string' && remote.Addr.startsWith('https://')) {
    if (!('AuthType' in remote) || (remote.AuthType !== 'tls' && remote.AuthType !== ''))
      throw new Error('Unsupported LXD remote authentication');
    const url = new URL(remote.Addr);
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash
    )
      throw new Error('Invalid LXD remote URL');
    if (!/^[A-Za-z0-9._-]+$/.test(name) || name === '.' || name === '..')
      throw new Error('Invalid LXD remote name');
    async function env(name: string): Promise<string> {
      const result = await exec({ command: 'printenv', args: [name] });
      if (result.exitCode !== 0 && result.exitCode !== 1) throw new Error(`Cannot read ${name}`);
      return result.exitCode === 0 ? result.stdout.replace(/\n$/, '') : '';
    }
    // The snap wrapper overwrites LXD_CONF; the native client uses it as given.
    // https://github.com/canonical/lxd/blob/main/lxc/main.go#L369-L383
    // https://github.com/canonical/lxd-pkg-snap/blob/latest-edge/snapcraft/commands/lxc
    const isSnap = await isSnapLxc();
    const configured = await env('LXD_CONF');
    const home = isSnap || !configured ? await env('HOME') : '';
    if ((isSnap || !configured) && !home)
      throw new Error('Cannot resolve LXD client configuration');
    const config = isSnap
      ? posix.join(home, 'snap', 'lxd', 'common', 'config')
      : configured || posix.join(home, '.config', 'lxc');
    const global = 'Global' in remote && remote.Global === true;
    const globalDir = global
      ? (await env('LXD_GLOBAL_CONF')) || (isSnap ? '/var/snap/lxd/common/global-conf' : '/etc/lxd')
      : config;
    const serverCert = posix.join(globalDir, 'servercerts', `${name}.crt`);
    const cert = await exec({ command: 'cat', args: ['--', serverCert] });
    if (cert.exitCode !== 0) throw new Error('Cannot read pinned LXD server certificate');
    const certificate = new X509Certificate(cert.stdout);
    const publicKey = certificate.publicKey.export({
      type: 'spki',
      format: 'der',
    });
    const pin = `sha256//${createHash('sha256').update(publicKey).digest('base64')}`;
    // LXD verifies against the certificate's first DNS name before trying the remote host.
    // https://github.com/canonical/lxd/blob/main/shared/network.go
    const dns = certificate.subjectAltName
      ?.split(', ')
      .find((entry) => entry.startsWith('DNS:'))
      ?.slice(4);
    if (dns && !/^[A-Za-z0-9.-]+$/.test(dns)) throw new Error('Unsupported certificate DNS name');
    const port = url.port || '443';
    const baseUrl = dns ? `https://${dns}:${port}` : url.origin;
    const connect = dns ? ['--connect-to', `${dns}:${port}:${url.hostname}:${port}`] : [];
    return {
      baseUrl,
      curlArgs: [
        '--cert',
        posix.join(config, 'client.crt'),
        '--key',
        posix.join(config, 'client.key'),
        '--cacert',
        serverCert,
        '--pinnedpubkey',
        pin,
        ...connect,
      ],
    };
  }
  throw new Error('Unsupported LXD remote');
}
