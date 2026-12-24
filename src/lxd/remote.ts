/** Resolve the lxc client's selected server for requests that require HTTP headers. */
import type { Exec } from '../exec.js';
import { parseProviderJson, providerError } from '../mutation-error.js';
import { posix } from 'node:path';
import { createHash, X509Certificate } from 'node:crypto';
import { lxdUsesHttpsProxy } from './proxy.js';

/** Arguments shared by every request to one resolved remote. */
export interface LxdRemote {
  readonly baseUrl: string;
  readonly curlArgs: readonly string[];
}

/** Resolve an operation's selected remote, or discover the current default through lxc. */
export async function resolveLxdRemote(exec: Exec, remoteName?: string): Promise<LxdRemote> {
  async function env(name: string): Promise<string> {
    const result = await exec({ command: 'printenv', args: [name] });
    if (result.exitCode !== 0 && result.exitCode !== 1) throw new Error(`Cannot read ${name}`);
    return result.exitCode === 0 ? result.stdout.replace(/\n$/, '') : '';
  }
  const configured = await env('LXD_CONF');
  if (configured.includes('$')) throw new Error('Unsupported LXD_CONF expansion');
  async function lxc(args: readonly string[]): Promise<string> {
    const result = await exec({ command: 'env', args: ['LXC_ALIASES=1', 'lxc', ...args] });
    if (result.exitCode !== 0) throw providerError('Cannot resolve LXD remote', result.stderr);
    return result.stdout;
  }
  async function isSnapLxc(): Promise<boolean> {
    const executable = await exec({ command: 'which', args: ['lxc'] });
    if (executable.exitCode !== 0) throw new Error('Cannot resolve lxc executable');
    const executablePath = executable.stdout.trim();
    const resolved = await exec({ command: 'readlink', args: ['-f', executablePath] });
    if (resolved.exitCode !== 0) throw new Error('Cannot resolve lxc executable');
    const path = resolved.stdout.trim();
    if (executablePath === '/snap/bin/lxc' || path === '/usr/bin/snap') return true;
    if (executablePath !== '/usr/bin/lxc' && path !== '/usr/bin/lxc')
      throw new Error('Unsupported LXD client launcher');
    return false;
  }
  const name = remoteName ?? (await lxc(['remote', 'get-default'])).trim();
  const list = parseProviderJson(await lxc(['remote', 'list', '--format', 'json']));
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
    // A wrapper may override socket environment even when a snap socket is writable.
    const snapLauncher = await isSnapLxc();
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
      if (snapLauncher) {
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
    const proxy = (await env('HTTPS_PROXY')) || (await env('https_proxy'));
    const noProxy = (await env('NO_PROXY')) || (await env('no_proxy'));
    if (lxdUsesHttpsProxy(remote.Addr, proxy, noProxy)) throw new Error('Unsupported LXD proxy');
    // The snap wrapper overwrites LXD_CONF; the native client uses it as given.
    // https://github.com/canonical/lxd/blob/main/lxc/main.go#L369-L383
    // https://github.com/canonical/lxd-pkg-snap/blob/latest-edge/snapcraft/commands/lxc
    const isSnap = await isSnapLxc();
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
    return {
      // Keep the remote authority for virtual-host routing and TLS verification.
      baseUrl: url.origin,
      curlArgs: [
        '--cert',
        posix.join(config, 'client.crt'),
        '--key',
        posix.join(config, 'client.key'),
        '--cacert',
        serverCert,
        '--pinnedpubkey',
        pin,
      ],
    };
  }
  throw new Error('Unsupported LXD remote');
}
