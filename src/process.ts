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
  /** Environment entries added to the service environment. */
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
  /** Settings configured at service creation. */
  readonly settings: Readonly<Record<string, SettingResult>>;
}

/** Rejects a launch before the command transport is invoked. */
export class ProcessLaunchRefusedError extends Error {}

/** Launch a transient service with settings configured before its executable starts. */
export async function launchSystemdProcess(
  options: SystemdProcessOptions,
): Promise<SystemdProcessHandle> {
  const { exec, unit, user, argv, settings } = options;
  if (
    !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(unit) ||
    unit.length > 240 ||
    unit.endsWith('.service.service')
  )
    throw new ProcessLaunchRefusedError('invalid unit');
  if (
    !user ||
    user.includes('\0') ||
    !argv.length ||
    !argv[0] ||
    argv[0].startsWith('-') ||
    (argv[0].includes('/') && !argv[0].startsWith('/')) ||
    argv.some((v) => v.includes('\0'))
  )
    throw new ProcessLaunchRefusedError('invalid user or argv');
  if (settings !== undefined && !isParsedSettings(settings))
    throw new ProcessLaunchRefusedError('expected parsed settings');
  const props: string[] = [];
  const outcomes: Record<string, SettingResult> = {};
  for (const [key, value] of Object.entries(settings ?? {})) {
    const valid =
      typeof value === 'number' &&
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
    outcomes[key] = { status: 'configured-only', reason: 'configured before exec; not observed' };
  }
  const name = unit.endsWith('.service') ? unit : `${unit}.service`;
  // systemd-run(1), version 255: a transient service is detached from its client;
  // --property, --unit, --uid, --working-directory and --setenv configure it.
  // --remain-after-exit retains successful exits for observation; --collect is
  // omitted because early collection would discard useful exit information.
  // https://www.freedesktop.org/software/systemd/man/255/systemd-run.html
  const args = [
    '--system',
    '--no-ask-password',
    '--remain-after-exit',
    '--expand-environment=no',
    `--unit=${name}`,
    `--uid=${user}`,
    '-p',
    'Type=exec',
    ...props,
  ];
  if (options.workingDirectory !== undefined) {
    if (!options.workingDirectory.startsWith('/') || options.workingDirectory.includes('\0'))
      throw new ProcessLaunchRefusedError('invalid working directory');
    args.push(`--working-directory=${options.workingDirectory}`);
  }
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || value.includes('\0'))
      throw new ProcessLaunchRefusedError('invalid environment');
    args.push(`--setenv=${key}=${value}`);
  }
  const result = await exec({ command: 'systemd-run', args: [...args, '--', ...argv] });
  if (result.exitCode !== 0) throw new Error(`systemd-run failed: ${result.stderr}`);
  // systemd 255 reads the unit's InvocationID after its start job completes.
  // Concurrent replacement can race even that read, so callers must serialize
  // lifecycle changes during launch. Do not add a later, wider-race read.
  // https://github.com/systemd/systemd/blob/v255/src/run/run.c
  const match = /Invocation ID:\s*([0-9a-f]{32})/i.exec(`${result.stdout}\n${result.stderr}`);
  return { unit: name, invocationId: match?.[1]?.toLowerCase() ?? null, settings: outcomes };
}

/** Read-only observation, scoped to one service invocation. */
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
    if (active === 'active' && sub === 'running') return { status: 'running' };
    if ((active === 'active' && sub === 'exited') || active === 'failed' || active === 'inactive') {
      const code = fields.get('ExecMainCode');
      const status = fields.get('ExecMainStatus');
      const codeNumber =
        code === 'exited' ? 1 : code === 'killed' ? 2 : code === 'dumped' ? 3 : Number(code);
      if (
        !fields.get('Result') ||
        !code ||
        !status ||
        ![1, 2, 3].includes(codeNumber) ||
        !/^\d+$/.test(status)
      )
        return unknown('exit status unavailable');
      return { status: 'exited', code: codeNumber, exitStatus: Number(status) };
    }
    return unknown('state is transitional or unrecognized');
  } catch {
    return unknown('observation failed');
  }
}
