/** Launch detached systemd services and observe their invocation identity. */
import type { Exec } from './exec.js';
import { isParsedSettings } from './settings.js';
import type { Settings, SettingResult } from './settings.js';
import { classifyInvocation, markLibraryError } from './invocation-boundary.js';

/** Inputs to a system-manager transient service launch. @public */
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

/** Identity and setting outcomes for a launched service. @public */
export interface SystemdProcessHandle {
  /** Service name. */
  readonly unit: string;
  /** Identifier printed by systemd-run, or null when unavailable. A concurrent
   * replacement can race systemd-run's own read; callers must serialize unit
   * lifecycle changes through launch to bind this identity to the launch. */
  readonly invocationId: string | null;
  /** Enforcement requires the matching invocation's verifier acknowledgement. */
  readonly settings: Readonly<Record<string, SettingResult>>;
}

/** Refuses invalid launch inputs before dispatch. @public */
export class ProcessLaunchRefusedError extends Error {
  /** Identify a validation refusal that occurred before dispatch. */
  constructor(message: string) {
    super(message);
    markLibraryError(this);
  }
}

// v255 quotes each ExecStart argument and escapes specifiers and shell syntax;
// control characters and trailing backslashes are refused conservatively.
// https://github.com/systemd/systemd/blob/v255/src/core/unit.c#L4147-L4233
const hasControl = (value: string): boolean =>
  Array.from(value).some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 32 || (code >= 127 && code <= 159) || (code >= 0xd800 && code <= 0xdfff);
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
  while IFS= read -r pid; do if [ "$pid" = "$$" ]; then member=yes; break; fi; done < "/sys/fs/cgroup$cg/cgroup.procs" || exit 122
  [ "$member" = yes ] || { echo 'cgroup membership mismatch' >&2; exit 122; }
  if [ "$memory" != - ]; then
    IFS= read -r actual < "/sys/fs/cgroup$cg/memory.max" || { echo 'memoryMax unreadable' >&2; exit 122; }
    [ "$actual" = "$memory" ] || { echo "memoryMax mismatch: $actual" >&2; exit 122; }
  fi
  if [ "$cpu" != - ]; then
    IFS= read -r actual < "/sys/fs/cgroup$cg/cpu.weight" && [ "$actual" = "$cpu" ] || { echo 'cpuWeight mismatch or unreadable' >&2; exit 123; }
  fi
fi
exec /usr/bin/systemd-notify --ready --status="container-pods verified $INVOCATION_ID" --exec -- ';' "$@"
`;

/** Launch a service whose verifier checks settings before running the payload.
 * With a confirmed notify boundary, success follows verification and readiness;
 * a changed service type can return sooner. Payload exec can fail afterwards.
 * The node's systemd configuration, including all drop-ins and dependencies, is trusted;
 * choose a unit-name prefix that no drop-in targets. Enforcement is reported only
 * when a subsequent read finds the verifier's exact status for that invocation.
 * A payload status update before the read leaves enforcement unconfirmed.
 * A requested memoryMax must be aligned to the target node's kernel page size.
 * @public
 */
export async function launchSystemdProcess(
  options: SystemdProcessOptions,
): Promise<SystemdProcessHandle> {
  return classifyInvocation(
    'launchSystemdProcess',
    async (boundary) => {
      const { exec, unit, user } = options;
      const argv = Object.freeze([...options.argv]);
      const env = Object.freeze({ ...options.env });
      const workingDirectory = options.workingDirectory;
      const inputSettings = options.settings;
      if (inputSettings !== undefined && !isParsedSettings(inputSettings))
        throw new ProcessLaunchRefusedError('expected parsed settings');
      const settings =
        inputSettings === undefined ? undefined : Object.freeze({ ...inputSettings });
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
        const property =
          key === 'cpuWeight' ? 'CPUWeight' : key === 'memoryMax' ? 'MemoryMax' : 'Nice';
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
      const commandArgs = [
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
      ];
      // v255's LINE_MAX is 1 MiB. Four bytes per input byte plus quoting is a
      // conservative bound for its escaped ExecStart serialization.
      // https://github.com/systemd/systemd/blob/v255/src/basic/fileio.h#L13
      if (
        commandArgs.reduce((size, arg) => size + 4 * Buffer.byteLength(arg) + 3, 10) >=
        1024 * 1024
      )
        throw new ProcessLaunchRefusedError('escaped ExecStart too long');
      const result = await boundary.dispatch(async () => {
        try {
          return await exec({ command: 'systemd-run', args: commandArgs });
        } catch {
          throw new Error('systemd-run transport failed');
        }
      });
      if (result.exitCode !== 0) throw new Error('systemd-run failed');
      // systemd 255 reads the unit's InvocationID after its start job completes.
      // Concurrent replacement can race even that read, so callers must serialize
      // lifecycle changes during launch. Do not add a later, wider-race read.
      // https://github.com/systemd/systemd/blob/v255/src/run/run.c
      const lines = `${result.stdout}\n${result.stderr}`.split('\n');
      const ids = lines.flatMap((line) => {
        const match = /^Running as unit: ([^;]+); invocation ID: ([0-9a-f]{32})$/i.exec(line);
        return match && match[1] === name && match[2] ? [match[2].toLowerCase()] : [];
      });
      const invocationId = ids.length === 1 ? (ids[0] ?? null) : null;
      // The verifier's status is an acknowledgement tied to its service invocation.
      // Readiness must gate the start job; a status alone does not establish that.
      // A later payload status update or collection makes confirmation unavailable.
      // systemd supplies INVOCATION_ID to service processes:
      // https://www.freedesktop.org/software/systemd/man/255/systemd.exec.html
      let confirmed = false;
      try {
        const show = await exec({
          command: 'systemctl',
          args: [
            'show',
            '--no-pager',
            '--property=InvocationID,Type,NotifyAccess,StatusText',
            '--',
            name,
          ],
        });
        const fields = show.stdout.split('\n');
        if (fields.at(-1) === '') fields.pop();
        confirmed =
          show.exitCode === 0 &&
          invocationId !== null &&
          fields.length === 4 &&
          fields.includes(`InvocationID=${invocationId}`) &&
          fields.includes('Type=notify') &&
          fields.includes('NotifyAccess=main') &&
          fields.includes(`StatusText=container-pods verified ${invocationId}`);
      } catch {
        /* A failed read cannot confirm the boundary. */
      }
      if (!confirmed)
        for (const key of Object.keys(outcomes))
          outcomes[key] = { status: 'configured-only', reason: 'readiness boundary not confirmed' };
      return {
        unit: name,
        invocationId,
        settings: outcomes,
      };
    },
    (error): error is ProcessLaunchRefusedError => error instanceof ProcessLaunchRefusedError,
  );
}

/** Read-only observation, scoped to one service invocation. For an exit, code
 * is the CLD discriminator and exitStatus is the exit code or signal number.
 * systemd's Result describes the service as a whole, not just its main process.
 * @public
 */
export type SystemdProcessObservation =
  | {
      /** The selected invocation is running. */
      readonly status: 'running';
    }
  | {
      /** The selected invocation has exited. */
      readonly status: 'exited';
      /** CLD discriminator describing how the main process ended. */
      readonly code: number;
      /** Exit code or signal number, interpreted using code. */
      readonly exitStatus: number;
    }
  | {
      /** The selected invocation could not be classified. */
      readonly status: 'unknown';
      /** Why the invocation's state could not be established. */
      readonly reason: string;
    };

/** Query one service without changing its state; ambiguous results are unknown. @public */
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
    const lines = result.stdout.split('\n');
    if (lines.at(-1) === '') lines.pop();
    for (const line of lines) {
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
