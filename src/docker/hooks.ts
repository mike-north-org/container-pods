/** A caller-selected hook sequence shares one run fence and guest context. */
import { randomUUID } from 'node:crypto';
import { parseGuestPasswd, parseProbeOutput } from '../template-probe.js';
import { templateHooks } from '../template-syntax.js';
import { dockerMutation } from './mutation.js';
import { dockerAdmission, hookRun } from './admission.js';
import { isDockerTemplate, type DockerTemplatePlan } from './template.js';
import { MutationError, type MutationOutcome } from '../mutation-error.js';
import { bindScope, type Scope } from './scope.js';

/** Command position and Engine exit evidence. No output or environment is logged.
 * @beta */
export interface DockerHookStep {
  /** Lifecycle property in the plan. */
  readonly hook: string;
  /** Parallel member name, absent for a single command. */
  readonly member?: string;
  /** Engine status, or null when execution could not be verified. Treat null as non-quiescent. */
  readonly exitCode: number | null;
  /** Admission failure classification, present only without exit evidence. */
  readonly outcome?: MutationOutcome;
  /** Non-enumerable failure cause. Caller callbacks may include private data. */
  readonly cause?: unknown;
}

/** Preserve shell order and insert missing container entries at the CLI cursor. @internal */
export function mergePath(shell: string, base: string, root: boolean) {
  const parts = shell.split(':');
  let cursor = 0;
  for (const path of base.split(':')) {
    const at = parts.indexOf(path);
    if (at >= 0) cursor = at + 1;
    else if (root || !path.split('/').slice(1).includes('sbin')) parts.splice(cursor++, 0, path);
  }
  return parts.join(':');
}

/** A stage is a barrier even when one sibling fails. @internal */
export async function stages(
  plan: DockerTemplatePlan,
  execute: (argv: readonly string[]) => Promise<number>,
) {
  const steps: DockerHookStep[] = [];
  for (const hook of templateHooks) {
    // Optional properties on the prototype carry no execution authority.
    if (!Object.hasOwn(plan.hooks, hook)) continue;
    const command = plan.hooks[hook];
    if (command === undefined) continue;
    const entries: [string | undefined, string | readonly string[]][] =
      typeof command === 'string' || Array.isArray(command)
        ? [[undefined, command as string | readonly string[]]]
        : Object.entries(command);
    const group = await Promise.all(
      entries.map(async ([member, value]) => {
        const position = { hook, ...(member === undefined ? {} : { member }) };
        try {
          return {
            ...position,
            exitCode: await execute(typeof value === 'string' ? ['/bin/sh', '-c', value] : value),
          };
        } catch (error) {
          const value = error instanceof Error && 'outcome' in error ? error.outcome : undefined;
          const outcome: MutationOutcome =
            value === 'not-applied' || value === 'failed' ? value : 'indeterminate';
          const failure = { ...position, exitCode: null, outcome };
          Object.defineProperty(failure, 'cause', {
            // Unwrap callback failures only. Admission errors own their Engine evidence.
            value:
              error instanceof MutationError &&
              outcome === 'not-applied' &&
              !('providerDiagnostic' in error)
                ? error.cause
                : error,
          });
          return failure;
        }
      }),
    );
    steps.push(...group);
    if (group.some((x) => x.exitCode !== 0 && x.exitCode !== 130)) break;
  }
  return steps;
}

/** Native Engine user selection preserves supplementary groups. Never use probe
 * data to select credentials or interpolate guest data into a shell command.
 * @see https://github.com/devcontainers/cli/blob/v0.93.0/src/spec-common/injectHeadless.ts
 * @internal */
export function dockerHooks(input: Scope) {
  const { base, connection, authorize } = bindScope(input);
  if (!base.dockerd) throw TypeError('Missing Docker daemon executable');
  const snapshot = {
    ...connection,
    ...base,
    dockerd: base.dockerd,
    ...(authorize ? { authorize } : {}),
  };
  return dockerMutation(
    'docker.runTemplateHooks',
    async (boundary, plan: DockerTemplatePlan, name: string, id: string) => {
      if (!isDockerTemplate(plan)) throw TypeError('Invalid Docker hook plan');
      const { run, user: configured, env } = await hookRun(snapshot, name, id);
      // Count only real mutating executor calls in the enclosing invocation.
      // The run lookup above is read-only. Nested admission owns its own grant.
      const target: Scope = {
        ...snapshot,
        exec: (request) => boundary.dispatch(() => connection.exec(request)),
      };
      const admit = dockerAdmission(target);
      const hook = dockerAdmission(target, 'hook');
      const probe = dockerAdmission({
        ...target,
        timeoutMs: Math.min(connection.timeoutMs, 10000),
      });
      const remote = Object.hasOwn(plan, 'remoteUser') ? plan.remoteUser : undefined;
      const user = remote ?? configured;
      const selector = user.split(':')[0];
      if (!selector) throw Error('Missing Docker hook user');
      if (!Object.keys(plan.hooks).length && !remote && !Object.hasOwn(plan, 'containerUser'))
        return [];
      const read = async (argv: string[], cwd?: string, shell = false) => {
        const result = await (shell ? probe : admit)(name, run, argv, {
          user,
          ...(cwd ? { cwd } : {}),
        });
        if (result.exitCode !== 0) throw Error('Docker hook preparation failed');
        return new TextDecoder('utf-8', { fatal: true }).decode(result.stdoutBytes);
      };
      const lines = (await read(['/bin/cat', '/etc/passwd'])).split('\n').filter((line) => {
        const fields = line.split(':');
        return /^\d+$/.test(selector)
          ? /^\d+$/.test(fields[2] ?? '') && Number(fields[2]) === Number(selector)
          : fields[0] === selector;
      });
      if (lines.length !== 1) throw Error('Ambiguous Docker hook account');
      const account = parseGuestPasswd(lines[0] ?? '');
      let cwd = account.home;
      if (env.HOME && env.HOME !== cwd) {
        if (account.uid === 0) cwd = env.HOME;
        else {
          const access = await admit(
            name,
            run,
            ['/bin/sh', '-c', '[ ! -e "$1" ] || [ -w "$1" ]', 'sh', env.HOME],
            { user },
          );
          if (access.exitCode === 0) cwd = env.HOME;
          else if (access.exitCode !== 1) throw Error('Docker home check failed');
        }
      }
      const status = await read(['/bin/cat', '/proc/self/status'], cwd);
      if (/^Uid:\s+(\d+)/m.exec(status)?.[1] !== String(account.uid))
        throw Error('Docker hook credential mismatch');
      if (!Object.keys(plan.hooks).length) return [];
      const mode = plan.userEnvProbe;
      let overlay: Record<string, string> = {};
      if (mode !== 'none') {
        const shell = env.SHELL || account.shell;
        if (!/^\/(?:[^/]+\/)*(?:sh|bash|dash|ash|ksh|zsh)$/.test(shell))
          throw Error('Unsupported Docker probe shell');
        const flag =
          mode === 'loginInteractiveShell' ? '-lic' : mode === 'loginShell' ? '-lc' : '-ic';
        // The closing marker ends stdout. A bare UUID ending in "e" is
        // indistinguishable from a truncated "exec attach failed" prefix.
        const marker = randomUUID() + '-';
        for (const [cmd, separator] of [
          ['cat /proc/self/environ', '\0'],
          ['printenv', '\n'],
        ] as const) {
          const output = await read(
            [shell, flag, 'echo -n ' + marker + '; ' + cmd + '; echo -n ' + marker],
            undefined,
            true,
          );
          if (separator === '\0' && !output.includes('\0') && output.includes(marker + marker))
            continue;
          overlay = parseProbeOutput(output, marker, separator);
          break;
        }
        if (overlay.PATH && env.PATH)
          overlay.PATH = mergePath(overlay.PATH, env.PATH, selector === 'root' || selector === '0');
      }
      // Engine supplies the configured base including any explicit PWD.
      const options = { user, cwd, tty: true, env: { ...overlay, ...plan.remoteEnv } };
      return stages(plan, async (argv) => (await hook(name, run, argv, options)).exitCode);
    },
  );
}
