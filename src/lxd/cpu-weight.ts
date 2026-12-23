/** Apply an exact CPU weight through LXD configuration and host cgroup observation. */
import type { Exec } from '../exec.js';
import {
  providerDiagnosticText,
  isMutationError,
  mutationFailure,
  providerError,
} from '../mutation-error.js';
import type { SettingRequest, SettingResult } from '../settings.js';
import { mergeCpuWeight, splitLxcLines } from './cpu-weight-merge.js';
import { namespacePreflightScript } from './namespace-preflight.js';

/** Observe a running init process's unified hierarchy before touching its weight. */
async function observeLive(
  run: Exec,
  path: string,
  weight: number,
  project: string,
  name: string,
  query: (path: string) => Promise<unknown>,
  endpoint: { socket: string; baseUrl: string },
): Promise<SettingResult> {
  let dispatched = false;
  try {
    const state = (await query(path.replace('?project=', '/state?project='))) as {
      status?: unknown;
      pid?: unknown;
    };
    if (
      state.status !== 'Running' ||
      typeof state.pid !== 'number' ||
      !Number.isSafeInteger(state.pid) ||
      state.pid <= 1
    )
      throw new Error('Running instance PID unavailable');
    dispatched = true;
    const live = await run({
      command: 'sh',
      signal: AbortSignal.timeout(60000),
      killSignal: 'SIGKILL',
      killProcessGroup: true,
      args: [
        '-c',
        namespacePreflightScript,
        'cpu-weight',
        '/proc',
        String(state.pid),
        endpoint.socket,
        `${endpoint.baseUrl}${path.replace('?project=', '/state?project=')}`,
        '/proc/self/fd',
        String(weight),
        `lxc.payload.${project === 'default' ? name : `${project}_${name}`}`,
        '/proc/self/mountinfo',
        '/sys/fs/cgroup',
      ],
    }).catch((error: unknown) => {
      throw mutationFailure('indeterminate', error);
    });
    if (live.exitCode !== 0 || live.signal !== null)
      throw mutationFailure(
        'indeterminate',
        providerError('Live CPU weight helper failed', live.stderr || live.signal || live.exitCode),
      );
    return { status: 'enforced' };
  } catch (error) {
    if (dispatched && isMutationError(error)) throw error;
    return {
      status: 'configured-only',
      reason: 'Cannot observe live CPU weight',
      providerDiagnostic: providerDiagnosticText(error),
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
  localEndpoint: () => Promise<{ socket: string; baseUrl: string } | undefined>,
  query: (path: string) => Promise<unknown>,
): Promise<SettingResult> {
  if (request.action === 'set' && (request.value < 1 || request.value > 10000))
    return { status: 'unsupported', reason: 'CPU weight must be between 1 and 10000' };
  const path = `/1.0/instances/${encodeURIComponent(name)}?project=${encodeURIComponent(project)}`;
  let written = false;
  let writing = false;
  try {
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
    const effectiveRaw = expanded['raw.lxc'];
    if (effectiveRaw !== undefined && typeof effectiveRaw !== 'string')
      throw new Error('Invalid expanded raw.lxc');
    const layout = /^[ \t]*lxc\.cgroup2?\.(?:dir(?:\.[^\s=]+)?|relative)[ \t]*=/;
    const explicitLayout = [old ?? '', effectiveRaw ?? ''].some((raw) =>
      splitLxcLines(raw).some((line) => layout.test(line)),
    );
    if (
      splitLxcLines(old ?? '').some((line) =>
        /^[ \t]*lxc\.(?:include|hook(?:\.[^\s=]+)?|net\.[^\s=]+\.script\.[^\s=]+|init\.cmd|execute\.cmd|cgroup2\.cpu\.weight\.[^\s=]+)[ \t]*=/.test(
          line,
        ),
      )
    )
      return { status: 'unsupported', reason: 'raw.lxc contains an opaque CPU weight directive' };
    const raw = mergeCpuWeight(old ?? '', request.action === 'set' ? request.value : undefined);
    writing = true;
    const write = await writeConfig(initial.etag, { 'raw.lxc': raw });
    writing = false;
    if (write === 'conflict')
      return { status: 'conflict', reason: 'Instance changed since it was read' };
    written = true;
    const updated = record(await query(path));
    const updatedConfig = record(updated['config']);
    if (raw === '' ? Object.hasOwn(updatedConfig, 'raw.lxc') : updatedConfig['raw.lxc'] !== raw)
      throw new Error('Persistent CPU weight read-back did not match');
    if (explicitLayout)
      return {
        status: 'configured-only',
        reason: 'Explicit cgroup layout prevents a safe live write',
      };
    const endpoint = await localEndpoint();
    if (!endpoint)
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
      query,
      endpoint,
    );
  } catch (error) {
    if (written && isMutationError(error) && error.outcome === 'indeterminate') throw error;
    if (written) throw mutationFailure('indeterminate', error);
    if (writing && isMutationError(error)) throw error;
    throw mutationFailure('not-applied', error);
  }
}
