/** Observe or explicitly install snapd on an apt-based target host. */
import type { Exec } from '../exec.js';
import { BootstrapDeadlineBeforeDispatch } from './bootstrap-deadline.js';
import type { LxdBootstrapOptions } from './bootstrap-options.js';
import type { BootstrapOutcome, BootstrapReason } from './bootstrap-outcome.js';

/** These dpkg states establish package absence even when a database entry remains. */
const absentSnapd =
  /^snapd(?::[^\t]+)?\t(?:deinstall ok config-files|(?:unknown|deinstall|purge) ok not-installed)$/;

/** Contact snapd directly and require its reported daemon version. */
async function version(exec: Exec, signal?: AbortSignal): Promise<string | undefined> {
  const result = await exec({
    command: 'curl',
    args: [
      '--disable',
      '--silent',
      '--show-error',
      '--fail',
      '--noproxy',
      '*',
      '--max-time',
      '60',
      '--unix-socket',
      '/run/snapd.socket',
      'http://./v2/system-info',
    ],
    signal,
  });
  if (result.exitCode !== 0 || result.signal !== null) return undefined;
  const data: unknown = JSON.parse(result.stdout);
  if (
    typeof data !== 'object' ||
    data === null ||
    !('type' in data) ||
    data.type !== 'sync' ||
    !('status-code' in data) ||
    data['status-code'] !== 200 ||
    !('result' in data) ||
    typeof data.result !== 'object' ||
    data.result === null ||
    !('version' in data.result) ||
    typeof data.result.version !== 'string' ||
    !data.result.version
  )
    return undefined;
  return data.result.version;
}

/** Execute while holding the host bootstrap lock; the caller controls apt installation. */
export async function ensureBootstrapSnapd(
  exec: Exec,
  choice: LxdBootstrapOptions['snapd'],
  signal?: AbortSignal,
): Promise<BootstrapOutcome> {
  let changed = false;
  let previousWrite = false;
  const failed = (reason: BootstrapReason): BootstrapOutcome => ({
    step: 'snapd',
    status: changed ? 'unverified' : 'failed',
    reason,
    mayHaveChanged: changed,
  });
  try {
    if (signal?.aborted) return failed('aborted');
    let observed: string | undefined;
    try {
      observed = await version(exec, signal);
    } catch {
      observed = undefined;
    }
    if (signal?.aborted) return failed('aborted');
    if (observed)
      return {
        step: 'snapd',
        status: 'already-satisfied',
        evidence: { kind: 'snapd', version: observed },
      };
    if (choice.kind === 'require-present') return failed('read-failed');
    const packages = await exec({
      command: 'dpkg-query',
      args: ['-W', '-f=${binary:Package}\t${Status}\n'],
      signal,
    });
    if (packages.exitCode !== 0 || packages.signal !== null || !packages.stdout.endsWith('\n'))
      return failed('read-failed');
    const rows = packages.stdout.trimEnd().split('\n');
    if (rows.some((row) => !/^[A-Za-z0-9.+:-]+\t\S+ \S+ \S+$/.test(row)))
      return failed('read-failed');
    if (rows.some((row) => /^snapd(?::[^\t]+)?\t/.test(row) && !absentSnapd.test(row)))
      return failed('read-failed');
    if (signal?.aborted) return failed('aborted');
    if (choice.updatePackageIndex) {
      changed = true;
      const update = await exec({ command: 'apt-get', args: ['update'], signal });
      if (update.exitCode !== 0 || update.signal !== null)
        return failed(signal?.aborted ? 'aborted' : 'write-failed');
      previousWrite = true;
    }
    if (signal?.aborted) return failed('aborted');
    changed = true;
    const install = await exec({ command: 'apt-get', args: ['install', '-y', 'snapd'], signal });
    if (install.exitCode !== 0 || install.signal !== null)
      return failed(signal?.aborted ? 'aborted' : 'write-failed');
    previousWrite = true;
    observed = await version(exec, signal);
    if (!observed) return failed('read-failed');
    return { step: 'snapd', status: 'changed', evidence: { kind: 'snapd', version: observed } };
  } catch (error) {
    if (error instanceof BootstrapDeadlineBeforeDispatch) changed = previousWrite;
    return failed(signal?.aborted ? 'aborted' : changed ? 'write-failed' : 'read-failed');
  }
}
