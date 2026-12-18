/** Apply an exact CPU weight through LXD configuration and host cgroup observation. */
import type { Exec } from '../exec.js';
import type { SettingRequest, SettingResult } from '../settings.js';
import { mergeCpuWeight } from './cpu-weight-merge.js';
import { payloadCgroup } from './cgroup-path.js';

// Resolve the kernel-provided path without following links outside its cgroup.
const liveScript = `set -eu
root=/sys/fs/cgroup
directory="$root$1"
test "$(stat -f -c %T -- "$root")" = cgroup2fs
test "$(cat -- "/proc/$3/cgroup")" = "0::$4"
test "$(realpath -e -- "$directory")" = "$directory"
test "$(realpath -e -- "$directory/cpu.weight")" = "$directory/cpu.weight"
printf '%s' "$2" > "$directory/cpu.weight"
cat -- "$directory/cpu.weight"`;

/** Observe a running init process's unified hierarchy before touching its weight. */
async function observeLive(
  run: Exec,
  path: string,
  weight: number,
  project: string,
  name: string,
): Promise<SettingResult> {
  try {
    const stateResponse = await run({
      command: 'lxc',
      args: ['query', path.replace('?project=', '/state?project=')],
    });
    if (stateResponse.exitCode !== 0) throw new Error(stateResponse.stderr);
    const state = JSON.parse(stateResponse.stdout) as { status?: unknown; pid?: unknown };
    if (
      state.status !== 'Running' ||
      typeof state.pid !== 'number' ||
      !Number.isSafeInteger(state.pid) ||
      state.pid <= 1
    )
      throw new Error('Running instance PID unavailable');
    const proc = await run({ command: 'cat', args: [`/proc/${String(state.pid)}/cgroup`] });
    if (proc.exitCode !== 0) throw new Error(proc.stderr);
    const lines = proc.stdout.trimEnd().split('\n');
    if (lines.length !== 1 || !lines[0]?.startsWith('0::'))
      throw new Error('Ambiguous cgroup membership');
    const group = lines[0].slice(3);
    const payload = payloadCgroup(group, project, name);
    if (!payload) throw new Error('Invalid or foreign cgroup path');
    const live = await run({
      command: 'sh',
      args: ['-c', liveScript, 'cpu-weight', payload, String(weight), String(state.pid), group],
    });
    if (live.exitCode !== 0) throw new Error(live.stderr);
    if (live.stdout !== `${String(weight)}\n`)
      throw new Error('CPU weight read-back mismatch or ambiguous');
    return { status: 'enforced' };
  } catch (error) {
    return {
      status: 'configured-only',
      reason: `Cannot observe live CPU weight: ${String(error)}`,
    };
  }
}

/** Persist a local raw LXC setting without masking profile configuration; live writes require proof of node locality. */
export async function applyCpuWeight(
  run: Exec,
  project: string,
  name: string,
  request: Exclude<SettingRequest<number>, { action: 'leave' }>,
  readInstance: () => Promise<{ instance: unknown; etag: string }>,
  writeConfig: (etag: string, config: Record<string, string>) => Promise<'written' | 'conflict'>,
  isLocalHost: () => Promise<boolean>,
): Promise<SettingResult> {
  if (request.action === 'set' && (request.value < 1 || request.value > 10000))
    return { status: 'unsupported', reason: 'CPU weight must be between 1 and 10000' };
  const path = `/1.0/instances/${encodeURIComponent(name)}?project=${encodeURIComponent(project)}`;
  try {
    const query = async (url: string): Promise<unknown> => {
      const response = await run({ command: 'lxc', args: ['query', url] });
      if (response.exitCode !== 0) throw new Error(response.stderr);
      return JSON.parse(response.stdout) as unknown;
    };
    const record = (value: unknown): Record<string, unknown> => {
      if (typeof value !== 'object' || value === null || Array.isArray(value))
        throw new Error('Invalid LXD response');
      return value as Record<string, unknown>;
    };
    const initial = await readInstance();
    const instance = record(initial.instance);
    if (instance['type'] !== 'container')
      return { status: 'unsupported', reason: 'CPU weight requires a container' };
    const projectData = record(
      await query(
        `/1.0/projects/${encodeURIComponent(project)}?project=${encodeURIComponent(project)}`,
      ),
    );
    const projectConfig = record(projectData['config']);
    if (
      projectConfig['restricted'] === 'true' &&
      projectConfig['restricted.containers.lowlevel'] !== 'allow'
    )
      return { status: 'unsupported', reason: 'The restricted project blocks raw.lxc' };
    const expanded = record(instance['expanded_config']);
    const config = record(instance['config']);
    if (expanded['limits.cpu.priority'])
      return { status: 'unsupported', reason: 'limits.cpu.priority controls CPU weight' };
    if (
      !Array.isArray(instance['profiles']) ||
      !instance['profiles'].every((p: unknown) => typeof p === 'string')
    )
      throw new Error('Invalid instance profiles');
    for (const profile of instance['profiles']) {
      const profilePath = `/1.0/profiles/${encodeURIComponent(profile)}?project=${encodeURIComponent(project)}`;
      const data = record(await query(profilePath));
      if (Object.hasOwn(record(data['config']), 'raw.lxc'))
        return { status: 'unsupported', reason: 'An attached profile supplies raw.lxc' };
    }
    const old = config['raw.lxc'];
    if (old !== undefined && typeof old !== 'string') throw new Error('Invalid raw.lxc');
    const raw = mergeCpuWeight(old ?? '', request.action === 'set' ? request.value : undefined);
    const write = await writeConfig(initial.etag, { 'raw.lxc': raw });
    if (write === 'conflict')
      return { status: 'conflict', reason: 'Instance changed since it was read' };
    const updated = record(await query(path));
    if ((record(updated['config'])['raw.lxc'] ?? '') !== raw)
      return { status: 'failed', error: 'Persistent CPU weight read-back did not match' };
    if (!(await isLocalHost()))
      return {
        status: 'configured-only',
        reason: 'The instance hosting node could not be verified locally',
      };
    return await observeLive(
      run,
      path,
      request.action === 'set' ? request.value : 100,
      project,
      name,
    );
  } catch (error) {
    return { status: 'failed', error: `Cannot configure CPU weight: ${String(error)}` };
  }
}
