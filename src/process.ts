/** Launch detached systemd services and observe their invocation identity. */
import type { Exec } from './exec.js';
import { isParsedSettings } from './settings.js';
import type { Settings, SettingResult } from './settings.js';

/** Inputs to a system-manager transient service launch. */
export interface SystemdProcessOptions {
  /** Command transport. */
  readonly exec: Exec;
  /** Caller-selected service name. */
  readonly unit: string;
  /** Explicit service user. */
  readonly user: string;
  /** Executable and its arguments. */
  readonly argv: readonly string[];
  /** Parser-owned launch settings. */
  readonly settings?: Settings;
  /** Absolute service working directory. */
  readonly workingDirectory?: string;
  /** Environment entries applied to the payload after readiness. */
  readonly env?: Readonly<Record<string, string>>;
}

/** Identity and setting outcomes for a launched service. */
export interface SystemdProcessHandle {
  /** Service name. */
  readonly unit: string;
  /** Identifier printed by systemd-run, or null when unavailable. A concurrent
   * replacement can race systemd-run's own read; callers must serialize unit
   * lifecycle changes through launch to bind this identity to the launch. */
  readonly invocationId: string | null;
  /** Settings verified in the main process before readiness. */
  readonly settings: Readonly<Record<string, SettingResult>>;
}

/** Refuses invalid inputs, unsafe unit configuration, or a failed start. */
export class ProcessLaunchRefusedError extends Error {}

// v255 quotes each ExecStart argument and escapes specifiers and shell syntax;
// control characters and trailing backslashes are refused conservatively.
// https://github.com/systemd/systemd/blob/v255/src/core/unit.c#L4147-L4233
const hasControl = (value: string): boolean =>
  Array.from(value).some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 32 || (code >= 127 && code <= 159);
  });

// The main process verifies its own effective values before notifying readiness.
// Positional parameters keep caller data out of shell source.
const verifyScript = `
nice=$1 memory=$2 cpu=$3
shift 3
[ "$1" = -- ] || exit 120
shift
if [ "$nice" != - ]; then
  IFS= read -r stat < /proc/self/stat || { echo 'nice unreadable' >&2; exit 121; }
  stat=\${stat##*) }
  check_nice() { set -- $stat; shift 16; [ "$1" = "$nice" ]; }
  check_nice || { echo 'nice mismatch' >&2; exit 121; }
fi
if [ "$memory" != - ] || [ "$cpu" != - ]; then
  cg=
  while IFS= read -r line; do case "$line" in 0::*) cg=\${line#0::};; esac; done < /proc/self/cgroup
  [ -n "$cg" ] || { echo 'cgroup unreadable' >&2; exit 122; }
  member=no
  while IFS= read -r pid; do [ "$pid" = "$$" ] && member=yes; done < "/sys/fs/cgroup$cg/cgroup.procs" || exit 122
  [ "$member" = yes ] || { echo 'cgroup membership mismatch' >&2; exit 122; }
  if [ "$memory" != - ]; then
    IFS= read -r actual < "/sys/fs/cgroup$cg/memory.max" && [ "$actual" = "$memory" ] || { echo 'memoryMax mismatch or unreadable' >&2; exit 122; }
  fi
  if [ "$cpu" != - ]; then
    IFS= read -r actual < "/sys/fs/cgroup$cg/cpu.weight" && [ "$actual" = "$cpu" ] || { echo 'cpuWeight mismatch or unreadable' >&2; exit 123; }
  fi
fi
exec /usr/bin/systemd-notify --ready --exec -- ';' "$@"
`;

/** Launch after verifying settings and sending readiness. Payload exec can fail afterwards.
 * The node's systemd configuration, including all drop-ins and dependencies, is trusted;
 * choose a unit-name prefix that no drop-in targets. */
export async function launchSystemdProcess(
  options: SystemdProcessOptions,
): Promise<SystemdProcessHandle> {
  const { exec, unit, user } = options;
  const argv = Object.freeze([...options.argv]);
  const env = Object.freeze({ ...options.env });
  const workingDirectory = options.workingDirectory;
  if (options.settings !== undefined && !isParsedSettings(options.settings))
    throw new ProcessLaunchRefusedError('expected parsed settings');
  const settings =
    options.settings === undefined ? undefined : Object.freeze({ ...options.settings });
  if (
    !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(unit) ||
    unit.length > 240 ||
    unit.endsWith('.service.service')
  )
    throw new ProcessLaunchRefusedError('invalid unit');
  if (
    !user ||
    hasControl(user) ||
    user.includes('\\') ||
    !argv.length ||
    !argv[0] ||
    argv[0].startsWith('-') ||
    argv[0].includes('=') ||
    (argv[0].includes('/') && !argv[0].startsWith('/')) ||
    argv.some((value) => hasControl(value) || value.endsWith('\\'))
  )
    throw new ProcessLaunchRefusedError('invalid user or argv');
  const props: string[] = [];
  const outcomes: Record<string, SettingResult> = {};
  for (const [key, value] of Object.entries(settings ?? {})) {
    const valid =
      typeof value === 'number' &&
      Number.isSafeInteger(value) &&
      (key === 'cpuWeight'
        ? value >= 1 && value <= 10000
        : key === 'memoryMax'
          ? value > 0
          : key === 'nice'
            ? value >= -20 && value <= 19
            : false);
    if (!valid) throw new ProcessLaunchRefusedError(`unsupported or invalid setting ${key}`);
    const property = key === 'cpuWeight' ? 'CPUWeight' : key === 'memoryMax' ? 'MemoryMax' : 'Nice';
    props.push('-p', `${property}=${String(value)}`);
    outcomes[key] = { status: 'enforced' };
  }
  const name = unit.endsWith('.service') ? unit : `${unit}.service`;
  // systemd-run(1), version 255: a transient service is detached from its client;
  // --property, --unit, --uid and --working-directory configure it.
  // --collect permits collection of completed units, so observation may be unknown.
  // systemd-notify --exec requires systemd 254 and a semicolon argument.
  // https://www.freedesktop.org/software/systemd/man/255/systemd-notify.html
  // https://www.freedesktop.org/software/systemd/man/255/systemd-run.html
  const args = [
    '--system',
    '--no-ask-password',
    '--collect',
    '--expand-environment=no',
    `--unit=${name}`,
    `--description=${name}`,
    `--uid=${user}`,
    '-p',
    'Type=notify',
    '-p',
    'NotifyAccess=main',
    ...props,
  ];
  if (workingDirectory !== undefined) {
    if (
      !workingDirectory.startsWith('/') ||
      hasControl(workingDirectory) ||
      workingDirectory.trim() !== workingDirectory ||
      workingDirectory.includes('\\')
    )
      throw new ProcessLaunchRefusedError('invalid working directory');
    args.push(`--working-directory=${workingDirectory}`);
  }
  const assignments: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || hasControl(value) || value.endsWith('\\'))
      throw new ProcessLaunchRefusedError('invalid environment');
    assignments.push(`${key}=${value}`);
  }
  const result = await exec({
    command: 'systemd-run',
    args: [
      ...args,
      '--',
      '/bin/sh',
      '-c',
      verifyScript,
      'container-pods-launch',
      String(settings?.nice ?? '-'),
      String(settings?.memoryMax ?? '-'),
      String(settings?.cpuWeight ?? '-'),
      '--',
      '/usr/bin/env',
      '--',
      ...assignments,
      ...argv,
    ],
  });
  if (result.exitCode !== 0)
    throw new ProcessLaunchRefusedError(`systemd-run failed: ${result.stderr}`);
  // systemd 255 reads the unit's InvocationID after its start job completes.
  // Concurrent replacement can race even that read, so callers must serialize
  // lifecycle changes during launch. Do not add a later, wider-race read.
  // https://github.com/systemd/systemd/blob/v255/src/run/run.c
  const lines = `${result.stdout}\n${result.stderr}`.split('\n');
  const ids = lines.flatMap((line) => {
    const match = /^Running as unit: ([^;]+); invocation ID: ([0-9a-f]{32})$/i.exec(line);
    return match && match[1] === name && match[2] ? [match[2].toLowerCase()] : [];
  });
  return {
    unit: name,
    invocationId: ids.length === 1 ? (ids[0] ?? null) : null,
    settings: outcomes,
  };
}

/** Read-only observation, scoped to one service invocation. For an exit, code
 * is the CLD discriminator and exitStatus is the exit code or signal number.
 * systemd's Result describes the service as a whole, not just its main process. */
export type SystemdProcessObservation =
  | { readonly status: 'running' }
  | { readonly status: 'exited'; readonly code: number; readonly exitStatus: number }
  | { readonly status: 'unknown'; readonly reason: string };

/** Query one service without changing its state; ambiguous results are unknown. */
export async function observeSystemdProcess(
  exec: Exec,
  handle: SystemdProcessHandle,
): Promise<SystemdProcessObservation> {
  const unknown = (reason: string): SystemdProcessObservation => ({ status: 'unknown', reason });
  if (
    !handle.invocationId ||
    !/^[0-9a-f]{32}$/.test(handle.invocationId) ||
    !/^[A-Za-z0-9_][A-Za-z0-9_.-]*\.service$/.test(handle.unit)
  )
    return unknown('invalid or unavailable invocation identity');
  try {
    const result = await exec({
      command: 'systemctl',
      args: [
        'show',
        '--no-pager',
        '--property=InvocationID,ActiveState,SubState,Result,ExecMainCode,ExecMainStatus',
        '--',
        handle.unit,
      ],
    });
    if (result.exitCode !== 0) return unknown('unit unavailable');
    const fields = new Map<string, string>();
    for (const line of result.stdout.trim().split('\n')) {
      const index = line.indexOf('=');
      if (index < 1 || fields.has(line.slice(0, index))) return unknown('invalid response');
      fields.set(line.slice(0, index), line.slice(index + 1));
    }
    if (fields.get('InvocationID')?.toLowerCase() !== handle.invocationId)
      return unknown('invocation changed or unavailable');
    if (
      ['ActiveState', 'SubState', 'Result', 'ExecMainCode', 'ExecMainStatus'].some(
        (key) => !fields.get(key),
      )
    )
      return unknown('incomplete response');
    const active = fields.get('ActiveState');
    const sub = fields.get('SubState');
    const code = fields.get('ExecMainCode') ?? '';
    const status = fields.get('ExecMainStatus') ?? '';
    const codeNumber =
      code === 'exited'
        ? 1
        : code === 'killed'
          ? 2
          : code === 'dumped'
            ? 3
            : /^[0-3]$/.test(code)
              ? Number(code)
              : -1;
    if (
      codeNumber < 0 ||
      !/^(0|[1-9][0-9]*)$/.test(status) ||
      Number(status) > 255 ||
      (codeNumber === 0 && status !== '0') ||
      (codeNumber >= 2 && (Number(status) < 1 || Number(status) > 64))
    )
      return unknown('invalid execution status');
    if (active === 'active' && sub === 'running') return { status: 'running' };
    if ((active === 'active' && sub === 'exited') || active === 'failed' || active === 'inactive') {
      if (![1, 2, 3].includes(codeNumber)) return unknown('exit status unavailable');
      return { status: 'exited', code: codeNumber, exitStatus: Number(status) };
    }
    return unknown('state is transitional or unrecognized');
  } catch {
    return unknown('observation failed');
  }
}
