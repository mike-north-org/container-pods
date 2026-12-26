/** Interpret the marked environment returned by a guest user's shell probe. */
import type { ExecResult } from './exec.js';
import { providerError } from './mutation-error.js';

/** Guest account fields needed to select credentials, home and shell. */
export interface GuestAccount {
  readonly name: string;
  readonly uid: number;
  readonly gid: number;
  readonly home: string;
  readonly shell: string;
  readonly groups?: readonly number[];
  readonly unlisted?: boolean;
}

/** Resolve an exec identity from the guest's account files, without NSS reverse lookup.
 * @see https://github.com/moby/sys/blob/main/user/user.go#L295-L396
 * @see https://github.com/util-linux/util-linux/blob/v2.39/sys-utils/setpriv.c#L648-L681
 */
export function resolveGuestFiles(passwd: string, group: string, selector: string): GuestAccount {
  const accounts: GuestAccount[] = passwd.split('\n').flatMap((line) => {
    const row = line.trim();
    if (!row || row.startsWith('#')) return [];
    const fields = row.split(':');
    const [name, , uid, gid, , home = '', shell = ''] = fields;
    if (name === undefined || !/^\+?\d+$/.test(uid ?? '') || !/^\+?\d+$/.test(gid ?? '')) return [];
    if (Number(uid) > 2147483647 || Number(gid) > 2147483647) return [];
    return [
      { name, uid: Number(uid), gid: Number(gid), home: home || '/', shell: shell || '/bin/sh' },
    ];
  });
  const numeric = /^\+?\d+$/.test(selector) ? Number(selector) : undefined;
  if (numeric !== undefined && (!Number.isSafeInteger(numeric) || numeric > 2147483647))
    throw new Error(`Cannot resolve guest user ${selector}: UID is out of range`);
  const found = accounts.find((account) =>
    numeric === undefined ? account.name === selector : account.uid === numeric,
  );
  if (!found && numeric === undefined)
    throw new Error(`Cannot resolve guest user ${selector}: no passwd entry`);
  const account = found ?? {
    name: selector,
    uid: numeric as number,
    gid: 0,
    home: '/',
    shell: '/bin/sh',
    unlisted: true,
  };
  const groups = group.split('\n').flatMap((line) => {
    const row = line.trim();
    if (!row || row.startsWith('#')) return [];
    const fields = row.split(':');
    if (!/^\+?\d+$/.test(fields[2] ?? '') || Number(fields[2]) > 2147483647) return [];
    return [
      {
        name: fields[0] ?? '',
        gid: Number(fields[2]),
        members: (fields[3] ?? '')
          .split(',')
          .map((member) => member.replace(/^[ \t\n\v\f\r]+/, ''))
          .filter(Boolean),
      },
    ];
  });
  const selected = account.unlisted
    ? []
    : groups.filter((entry) => entry.members.includes(account.name)).map((entry) => entry.gid);
  // Docker exec includes the primary group alongside membership-derived groups.
  // https://github.com/moby/moby/blob/master/daemon/oci_linux.go#L169-L196
  const ids = [...new Set([account.gid, ...selected])];
  // glibc's NSS files reader skips leading whitespace before parsing each line.
  // https://github.com/bminor/glibc/blob/release/2.39/master/nss/nss_readline.c#L58-L71
  const userCollision = passwd
    .split('\n')
    .map((line) => line.replace(/^[ \t\n\v\f\r]+/, '').split(':')[0])
    .find((name) => name === String(account.uid));
  if (userCollision) throw providerError('Ambiguous numeric user entry', userCollision);
  for (const id of [account.gid, ...ids]) {
    const collision = group
      .split('\n')
      .map((line) => line.replace(/^[ \t\n\v\f\r]+/, '').split(':')[0])
      .find((name) => name === String(id));
    if (collision) throw providerError('Ambiguous numeric group entry', collision);
  }
  return { ...account, groups: ids };
}

/** Read group membership for the selected account name from the guest database. */
export function resolveGuestGroups(
  _exec: (name: string, argv: readonly string[]) => Promise<ExecResult>,
  _name: string,
  account: GuestAccount,
): readonly number[] {
  if (account.groups === undefined)
    throw providerError('Cannot resolve guest groups', account.name);
  return account.groups;
}

/** Shell startup modes supported by the devcontainer environment probe. @public */
export type UserEnvProbe = 'none' | 'interactiveShell' | 'loginShell' | 'loginInteractiveShell';

/** Immutable user and environment options for guest command execution. @public */
export interface RemoteOptions {
  /** Guest account selected for remote commands, when specified. */
  readonly remoteUser?: string;
  /** Environment overrides applied to guest commands. */
  readonly remoteEnv?: Readonly<Record<string, string>>;
  /** Shell startup mode used to observe the guest environment. */
  readonly userEnvProbe: UserEnvProbe;
}

/** Parse remote options without retaining references to caller-owned environment values. */
export function parseRemoteOptions(input: Readonly<Record<string, unknown>>): RemoteOptions {
  const user = input.remoteUser;
  if (
    user !== undefined &&
    (typeof user !== 'string' || !user || user.startsWith('-') || /[\p{Cc}:]/u.test(user))
  )
    throw new TypeError(
      'Invalid remoteUser: expected a nonempty user string without control characters, colon or leading hyphen',
    );
  const mode = input.userEnvProbe === undefined ? 'loginInteractiveShell' : input.userEnvProbe;
  if (
    typeof mode !== 'string' ||
    !['none', 'interactiveShell', 'loginShell', 'loginInteractiveShell'].includes(mode)
  )
    throw new TypeError('Invalid userEnvProbe: expected a supported probe mode');
  let environment: Readonly<Record<string, string>> | undefined;
  if (input.remoteEnv !== undefined) {
    if (
      typeof input.remoteEnv !== 'object' ||
      input.remoteEnv === null ||
      Array.isArray(input.remoteEnv)
    )
      throw new TypeError('Invalid remoteEnv: expected object');
    const entries: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const [key, value] of Object.entries(input.remoteEnv)) {
      if (value === null)
        throw new TypeError(
          'Unsupported template key: remoteEnv (cannot unset inherited variables)',
        );
      if (value === '') throw new TypeError(`Invalid remoteEnv ${key}: empty value`);
      if (
        !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ||
        typeof value !== 'string' ||
        !value ||
        value.includes('\0')
      )
        throw new TypeError(
          `Invalid remoteEnv ${key}: expected a valid name and nonempty string without NUL`,
        );
      entries[key] = value;
    }
    environment = Object.freeze(entries);
  }
  return Object.freeze({
    ...(user === undefined ? {} : { remoteUser: user }),
    ...(environment === undefined ? {} : { remoteEnv: environment }),
    userEnvProbe: mode as UserEnvProbe,
  });
}

/** Resolved credentials and the environment to use for guest commands. */
export interface PreparedGuest {
  readonly account: GuestAccount;
  readonly environment: Readonly<Record<string, string>>;
  readonly implicitHome: boolean;
}

/** Read only the environment entries supplied by the guest execution mechanism. */
export async function observeGuestEnvironment(
  exec: (name: string, argv: readonly string[]) => Promise<ExecResult>,
  name: string,
): Promise<Record<string, string>> {
  const result = await exec(name, ['/usr/bin/env', '-0']);
  if (result.exitCode !== 0 || result.signal !== null)
    throw providerError('Guest environment read with /usr/bin/env failed', result.stderr);
  const environment: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const entry of result.stdout.split('\0')) {
    const separator = entry.indexOf('=');
    if (separator > 0) environment[entry.slice(0, separator)] = entry.slice(separator + 1);
  }
  return environment;
}

/** Preserve launch's separate hostname lookup when the executor omits that variable. */
export async function readGuestEnvironment(
  exec: (name: string, argv: readonly string[]) => Promise<ExecResult>,
  name: string,
): Promise<Record<string, string>> {
  const environment = await observeGuestEnvironment(exec, name);
  if (!Object.hasOwn(environment, 'HOSTNAME')) {
    const hostname = await exec(name, ['/usr/bin/env', '-i', '--', '/usr/bin/hostname']);
    if (hostname.exitCode !== 0 || hostname.signal !== null || !hostname.stdout.trim())
      throw providerError('Guest hostname read with /usr/bin/hostname failed', hostname.stderr);
    environment.HOSTNAME = hostname.stdout.trim();
  }
  return environment;
}

/** A preparation reason established by a library-selected guest check. */
export class GuestPreparationError extends Error {}

/** Resolve the account and combine its probed environment with explicit overrides. */
export async function prepareGuest(
  exec: (
    name: string,
    argv: readonly string[],
    options?: { signal?: AbortSignal; cwd?: string },
  ) => Promise<ExecResult>,
  name: string,
  user: string,
  mode: UserEnvProbe,
  container: Readonly<Record<string, string>>,
  remote: Readonly<Record<string, string>>,
  marker: string,
  configured: Readonly<Record<string, string>> = {},
  lifetime?: { readonly signal: AbortSignal | undefined },
): Promise<PreparedGuest> {
  const resolved = await resolveGuestAccount(exec, name, user);
  const groups = resolveGuestGroups(exec, name, resolved);
  const account = { ...resolved, groups, shell: configured.SHELL || resolved.shell };
  try {
    await verifyGuestCredentials(exec, name, account);
  } catch (error) {
    let missing = false;
    try {
      const home = await exec(name, ['/usr/bin/test', '-d', account.home]);
      missing = home.exitCode === 1 && home.signal === null;
    } catch {
      // An unavailable diagnostic check cannot replace the original failure.
    }
    if (missing)
      throw new GuestPreparationError(`Guest account home is unavailable: ${account.home}`);
    throw error;
  }
  const baseline: Record<string, string> = {
    ...container,
    HOME: configured.HOME ?? account.home,
    PATH: configured.PATH ?? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  };
  if (!Object.hasOwn(configured, 'USER')) delete baseline.USER;
  if (!Object.hasOwn(configured, 'LOGNAME')) delete baseline.LOGNAME;
  if (!Object.hasOwn(configured, 'SHELL')) delete baseline.SHELL;
  if (!Object.hasOwn(configured, 'LANG')) delete baseline.LANG;
  if (configured.TERM === undefined) delete baseline.TERM;
  else baseline.TERM = configured.TERM;
  const probed = await probeGuestEnvironment(exec, name, account, mode, marker, baseline, lifetime);
  // System configuration is available, so a probed PATH replaces the container PATH.
  // https://github.com/devcontainers/cli/blob/main/src/spec-common/injectHeadless.ts#L864-L870
  return {
    account,
    environment: mergeGuestEnvironment({ TERM: 'xterm', ...baseline }, probed, remote),
    implicitHome:
      !Object.hasOwn(configured, 'HOME') &&
      (!Object.hasOwn(probed, 'HOME') || probed.HOME === baseline.HOME) &&
      !Object.hasOwn(remote, 'HOME'),
  };
}

/** Combine the container, probed shell, and explicit remote environment in precedence order. */
export function mergeGuestEnvironment(
  container: Readonly<Record<string, string>>,
  probed: Readonly<Record<string, string>>,
  remote: Readonly<Record<string, string>>,
): Record<string, string> {
  return { ...container, ...probed, ...remote };
}

/** Probe the account's shell environment, refusing a failed or incomplete probe. */
export async function probeGuestEnvironment(
  exec: (
    name: string,
    argv: readonly string[],
    options?: { signal?: AbortSignal; cwd?: string },
  ) => Promise<ExecResult>,
  name: string,
  account: GuestAccount,
  mode: UserEnvProbe,
  marker: string,
  environment?: Readonly<Record<string, string>>,
  lifetime?: { readonly signal: AbortSignal | undefined },
): Promise<Record<string, string>> {
  if (mode === 'none') return {};
  if (!/^[a-zA-Z0-9-]+$/.test(marker)) throw new Error('Invalid probe marker');
  const shellName = account.shell.split('/').at(-1) ?? '';
  const powershell = /^pwsh(-preview)?$/.test(shellName);
  if (!powershell && !['sh', 'bash', 'dash', 'ash', 'ksh', 'zsh'].includes(shellName))
    throw providerError('Unsupported probe shell', account.shell);
  // https://github.com/devcontainers/cli/blob/main/src/spec-common/injectHeadless.ts#L802-L819
  const args = powershell
    ? mode === 'loginInteractiveShell' || mode === 'loginShell'
      ? ['-Login', '-Command']
      : ['-Command']
    : [mode === 'loginInteractiveShell' ? '-lic' : mode === 'loginShell' ? '-lc' : '-ic'];
  for (const [command, separator] of [
    ['/bin/cat /proc/self/environ', '\0'],
    ['/usr/bin/printenv', '\n'],
  ] as const) {
    const marked = powershell
      ? `if (!(Test-Path -LiteralPath '/bin/cat' -PathType Leaf)) { [Console]::Error.WriteLine('missing /bin/cat'); exit 127 }; if (!(Test-Path -LiteralPath '/usr/bin/printenv' -PathType Leaf)) { [Console]::Error.WriteLine('missing /usr/bin/printenv'); exit 127 }; [Console]::Out.Write('${marker}'); ${command}; [Console]::Out.Write('${marker}')`
      : `[ -x /bin/cat ] || { echo 'missing /bin/cat' >&2; exit 127; }; [ -x /usr/bin/printenv ] || { echo 'missing /usr/bin/printenv' >&2; exit 127; }; echo -n ${marker}; ${command}; echo -n ${marker}`;
    const argv = guestCommand(account, [account.shell, ...args, marked], environment);
    const result = lifetime
      ? await exec(name, argv, lifetime.signal ? { signal: lifetime.signal } : {})
      : await legacyProbe((signal) => exec(name, argv, { signal }));
    if (result.exitCode !== 0 || result.signal !== null)
      throw providerError('Shell probe failed', result.stderr);
    try {
      return parseProbeOutput(result.stdout, marker, separator);
    } catch (error) {
      if (separator === '\0' && result.stdout.includes('\0')) throw error;
      // A missing marked payload can mean procfs is unavailable to the shell.
    }
  }
  throw new Error('Invalid shell probe output from /bin/cat and /usr/bin/printenv');
}

/** Preserve the launch path's probe timeout. Live convergence supplies the caller's lifetime. */
async function legacyProbe(
  exec: (signal: AbortSignal) => Promise<ExecResult>,
): Promise<ExecResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error('Shell probe timed out after 10 seconds'));
      controller.abort();
    }, 10000);
  });
  try {
    return await Promise.race([exec(controller.signal), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Execute with resolved credentials; setpriv's execvp may run a non-shebang file with a shell.
 * @see https://github.com/util-linux/util-linux/blob/v2.39/sys-utils/setpriv.c#L1006
 */
export function guestCommand(
  account: GuestAccount,
  argv: readonly string[],
  environment?: Readonly<Record<string, string>>,
  cwd = account.home,
): readonly string[] {
  if (account.groups === undefined) throw new Error('Guest groups are unavailable');
  const groups = account.groups ?? [];
  return [
    '/usr/bin/env',
    '-i',
    '/usr/bin/setpriv',
    '--reuid',
    String(account.uid),
    '--regid',
    String(account.gid),
    ...(groups.length ? ['--groups', groups.join(',')] : ['--clear-groups']),
    '--',
    '/usr/bin/env',
    '-i',
    `--chdir=${cwd}`,
    '--',
    ...Object.entries(environment ?? {}).map(([key, value]) => `${key}=${value}`),
    ...argv,
  ];
}

/** Verify credential setup. Launch also checks home access by default. */
export async function verifyGuestCredentials(
  exec: (name: string, argv: readonly string[]) => Promise<ExecResult>,
  name: string,
  account: GuestAccount,
  cwd = account.home,
): Promise<void> {
  const result = await exec(name, guestCommand(account, ['/bin/true'], undefined, cwd));
  if (result.exitCode !== 0 || result.signal !== null)
    throw providerError('Guest credential setup failed', result.stderr);
}

/** Interpret one passwd database entry, refusing identities that cannot be used safely. */
export function parseGuestPasswd(output: string): GuestAccount {
  const fields = output.replace(/\n$/, '').split(':');
  const [name, , uidText, gidText, , home, shell] = fields;
  if (
    fields.length !== 7 ||
    !name ||
    !uidText ||
    !gidText ||
    !/^\d+$/.test(uidText) ||
    !/^\d+$/.test(gidText) ||
    !Number.isSafeInteger(Number(uidText)) ||
    !Number.isSafeInteger(Number(gidText)) ||
    !home?.startsWith('/') ||
    (shell !== '' && !shell?.startsWith('/')) ||
    fields.some((field) => /[\r\n\0]/.test(field))
  )
    throw new Error('Invalid guest passwd entry');
  return { name, uid: Number(uidText), gid: Number(gidText), home, shell: shell || '/bin/sh' };
}

/** Resolve credentials from the guest files used by container exec. */
export async function resolveGuestAccount(
  exec: (name: string, argv: readonly string[]) => Promise<ExecResult>,
  name: string,
  user: string,
): Promise<GuestAccount> {
  const read = async (path: string): Promise<string> => {
    const result = await exec(name, ['/usr/bin/env', '-i', '--', '/usr/bin/cat', path]);
    if (
      result.exitCode === 1 &&
      result.signal === null &&
      result.stderr.includes(path) &&
      result.stderr.includes('No such file or directory')
    )
      return '';
    if (result.exitCode !== 0 || result.signal !== null)
      throw providerError(`Cannot read ${path} with /usr/bin/cat`, result.stderr);
    return result.stdout;
  };
  return resolveGuestFiles(await read('/etc/passwd'), await read('/etc/group'), user);
}

/** Extract null-separated environment entries and discard the probe's working directory. */
export function parseProbeOutput(
  output: string,
  marker: string,
  separator = '\0',
): Record<string, string> {
  const start = output.indexOf(marker);
  const end = start < 0 ? -1 : output.lastIndexOf(marker);
  if (start < 0 || end <= start + marker.length) throw new Error('Invalid shell probe output');
  const env: Record<string, string> = Object.create(null) as Record<string, string>;
  const payload = output.slice(start + marker.length, end);
  if (separator === '\0' && !payload.endsWith('\0')) throw new Error('Invalid shell probe output');
  // The CLI's printenv fallback splits lines at their first equals sign.
  // https://github.com/devcontainers/cli/blob/main/src/spec-common/injectHeadless.ts#L849-L864
  if (separator === '\n') {
    for (const entry of payload.split('\n')) {
      const equals = entry.indexOf('=');
      if (equals !== -1) env[entry.slice(0, equals)] = entry.slice(equals + 1);
    }
    if (Object.keys(env).length === 0) throw new Error('Invalid shell probe output');
    delete env.PWD;
    return env;
  }
  for (const entry of payload.split(separator)) {
    if (!entry) continue;
    const equals = entry.indexOf('=');
    if (
      equals <= 0 ||
      !/^(?:[A-Za-z_][A-Za-z0-9_]*|BASH_FUNC_[^\0=]+%%)$/.test(entry.slice(0, equals)) ||
      entry.slice(0, equals).includes(marker)
    )
      throw new Error('Invalid shell probe output');
    env[entry.slice(0, equals)] = entry.slice(equals + 1);
  }
  if (Object.keys(env).length === 0) throw new Error('Invalid shell probe output');
  delete env.PWD;
  return env;
}
