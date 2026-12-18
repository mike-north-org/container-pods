/** Interpret the marked environment returned by a guest user's shell probe. */
import type { ExecResult } from './exec.js';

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

/** Read group membership for the selected account name from the guest database. */
export async function resolveGuestGroups(
  exec: (name: string, argv: readonly string[]) => Promise<ExecResult>,
  name: string,
  account: GuestAccount,
): Promise<readonly number[]> {
  if (account.unlisted) return [];
  const result = await exec(name, [
    '/usr/bin/env',
    '-i',
    '--',
    '/usr/bin/id',
    '-G',
    '--',
    account.name,
  ]);
  if (result.exitCode !== 0 || result.signal !== null)
    throw new Error(
      `Cannot resolve groups for ${account.name} with /usr/bin/id: ${result.stderr || 'group lookup failed'}`,
    );
  const fields = result.stdout.trim().split(/\s+/);
  if (
    !fields.length ||
    fields.some((field) => !/^\d+$/.test(field) || !Number.isSafeInteger(Number(field)))
  )
    throw new Error(`Cannot resolve groups for ${account.name}: invalid group list`);
  return fields.map(Number);
}

/** Shell startup modes supported by the devcontainer environment probe. */
export type UserEnvProbe = 'none' | 'interactiveShell' | 'loginShell' | 'loginInteractiveShell';

/** Immutable user and environment options for guest command execution. */
export interface RemoteOptions {
  readonly remoteUser?: string;
  readonly remoteEnv?: Readonly<Record<string, string>>;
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
}

/** Read the environment supplied by the guest execution mechanism before user overrides. */
export async function readGuestEnvironment(
  exec: (name: string, argv: readonly string[]) => Promise<ExecResult>,
  name: string,
): Promise<Record<string, string>> {
  const result = await exec(name, ['/usr/bin/env', '-0']);
  if (result.exitCode !== 0 || result.signal !== null)
    throw new Error(
      `Guest environment read with /usr/bin/env failed: ${result.stderr || 'command failed'}`,
    );
  const environment: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const entry of result.stdout.split('\0')) {
    const separator = entry.indexOf('=');
    if (separator > 0) environment[entry.slice(0, separator)] = entry.slice(separator + 1);
  }
  if (!Object.hasOwn(environment, 'HOSTNAME')) {
    const hostname = await exec(name, ['/usr/bin/env', '-i', '--', '/usr/bin/hostname']);
    if (hostname.exitCode !== 0 || hostname.signal !== null || !hostname.stdout.trim())
      throw new Error(
        `Guest hostname read with /usr/bin/hostname failed: ${hostname.stderr || 'empty hostname'}`,
      );
    environment.HOSTNAME = hostname.stdout.trim();
  }
  return environment;
}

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
): Promise<PreparedGuest> {
  const resolved = await resolveGuestAccount(exec, name, user);
  const groups = await resolveGuestGroups(exec, name, resolved);
  const account = { ...resolved, groups, shell: configured.SHELL || resolved.shell };
  await verifyGuestCredentials(exec, name, account);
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
  const probed = await probeGuestEnvironment(exec, name, account, mode, marker, baseline);
  // System configuration is available, so a probed PATH replaces the container PATH.
  // https://github.com/devcontainers/cli/blob/main/src/spec-common/injectHeadless.ts#L864-L870
  return {
    account,
    environment: mergeGuestEnvironment({ TERM: 'xterm', ...baseline }, probed, remote),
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
): Promise<Record<string, string>> {
  if (mode === 'none') return {};
  if (!/^[a-zA-Z0-9-]+$/.test(marker)) throw new Error('Invalid probe marker');
  const shellName = account.shell.split('/').at(-1) ?? '';
  const args = /^pwsh(-preview)?$/.test(shellName)
    ? mode === 'loginInteractiveShell' || mode === 'loginShell'
      ? ['-Login', '-Command']
      : ['-Command']
    : [mode === 'loginInteractiveShell' ? '-lic' : mode === 'loginShell' ? '-lc' : '-ic'];
  for (const [command, separator] of [
    ['/bin/cat /proc/self/environ', '\0'],
    ['/usr/bin/printenv', '\n'],
  ] as const) {
    const marked = `[ -x /bin/cat ] || { echo 'missing /bin/cat' >&2; exit 127; }; [ -x /usr/bin/printenv ] || { echo 'missing /usr/bin/printenv' >&2; exit 127; }; echo -n ${marker}; ${command}; echo -n ${marker}`;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error('Shell probe timed out after 10 seconds'));
        controller.abort();
      }, 10000);
    });
    let result: ExecResult;
    try {
      result = await Promise.race([
        exec(name, guestCommand(account, [account.shell, ...args, marked], environment), {
          signal: controller.signal,
          cwd: account.home,
        }),
        timeout,
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    if (result.exitCode !== 0 || result.signal !== null)
      throw new Error(
        `Shell probe using ${account.shell}, /usr/bin/env and /usr/bin/setpriv failed: ${result.stderr || 'command failed'}`,
      );
    try {
      return parseProbeOutput(result.stdout, marker, separator);
    } catch {
      // A missing marked payload can mean procfs is unavailable to the shell.
    }
  }
  throw new Error('Invalid shell probe output from /bin/cat and /usr/bin/printenv');
}

/** Execute with resolved credentials; setpriv's execvp may run a non-shebang file with a shell.
 * @see https://github.com/util-linux/util-linux/blob/v2.39/sys-utils/setpriv.c#L1006
 */
export function guestCommand(
  account: GuestAccount,
  argv: readonly string[],
  environment?: Readonly<Record<string, string>>,
): readonly string[] {
  if (account.groups === undefined) throw new Error('Guest groups are unavailable');
  const groups = account.groups ?? [];
  return [
    '/usr/bin/env',
    '-i',
    ...Object.entries(environment ?? {}).map(([key, value]) => `${key}=${value}`),
    '/usr/bin/setpriv',
    '--reuid',
    String(account.uid),
    '--regid',
    String(account.gid),
    ...(groups.length ? ['--groups', groups.join(',')] : ['--clear-groups']),
    '--',
    ...argv,
  ];
}

/** Check that the guest can enter the requested credentials before running user hooks. */
export async function verifyGuestCredentials(
  exec: (name: string, argv: readonly string[]) => Promise<ExecResult>,
  name: string,
  account: GuestAccount,
): Promise<void> {
  const result = await exec(name, guestCommand(account, ['/bin/true']));
  if (result.exitCode !== 0 || result.signal !== null)
    throw new Error(
      `Guest credential setup using /usr/bin/env, /usr/bin/setpriv and /bin/true failed: ${result.stderr || 'command failed'}`,
    );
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

/** Resolve an account in the started guest so NSS-backed databases are respected. */
export async function resolveGuestAccount(
  exec: (name: string, argv: readonly string[]) => Promise<ExecResult>,
  name: string,
  user: string,
): Promise<GuestAccount> {
  const result = await exec(name, ['/usr/bin/env', '-i', '--', '/usr/bin/getent', 'passwd', user]);
  const numeric = /^\+?\d+$/.test(user) ? Number(user) : undefined;
  if (numeric !== undefined && (!Number.isSafeInteger(numeric) || numeric > 2147483647))
    throw new Error(`Cannot resolve guest user ${user}: UID is out of range`);
  if (result.exitCode === 2 && result.signal === null && numeric !== undefined)
    return { name: user, uid: numeric, gid: 0, home: '/root', shell: '/bin/sh', unlisted: true };
  if (result.exitCode !== 0 || result.signal !== null)
    throw new Error(
      `Cannot resolve guest user ${user} with /usr/bin/getent: ${result.stderr || 'passwd lookup failed'}`,
    );
  const account = parseGuestPasswd(result.stdout);
  if (numeric === undefined ? account.name !== user : account.uid !== numeric)
    throw new Error(`Cannot resolve guest user ${user}: passwd entry does not match selector`);
  return account;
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
  for (const entry of output.slice(start + marker.length, end).split(separator)) {
    const equals = entry.indexOf('=');
    if (equals > 0) env[entry.slice(0, equals)] = entry.slice(equals + 1);
  }
  if (Object.keys(env).length === 0) throw new Error('Invalid shell probe output');
  delete env.PWD;
  return env;
}
