/** Launch a bare pod from an explicit folder, then run authorized host commands in lifecycle order. */
import { randomUUID } from 'node:crypto';
import type { BareCreateOptions, BareDriver } from '../bare-driver.js';
import type { ExecResult } from '../exec.js';
import { providerDiagnosticText, providerError } from '../mutation-error.js';
import {
  isApplyResultForRequest,
  type ParsedApplyRequest,
  type ParsedApplyResult,
  type SettingRequest,
  type SettingResult,
} from '../settings.js';
import { parseProbeOutput, type UserEnvProbe } from '../template-probe.js';
import { templateHooks } from '../template-syntax.js';
import type { TemplateLaunchResult, TemplateStep } from '../template.js';
import { validateBarePath } from './path.js';
import { isBareTemplate, type BareTemplatePlan } from './template.js';

/** Choices a template cannot make for the caller.
 * @beta */
export interface BareTemplateLaunchOptions {
  /** Absolute node directory copied into the new pod's workspace. */
  readonly folder: string;
  /**
   * Whether this template's lifecycle commands may run on the host. They have
   * the full access of the account behind the driver's executor, without
   * isolation. Launch refuses a plan with commands before contacting the node
   * unless this is true.
   */
  readonly allowHostCommands: boolean;
  /**
   * Probe mode for commands when the template declares none. Modes other than
   * `none` run the account's own shell startup files. Required in that case.
   */
  readonly probeWhenOmitted?: UserEnvProbe;
  /** Metadata committed with the new pod, for creation recovery. */
  readonly create?: BareCreateOptions;
}

/** Account observed from inside the pod's own execution path. */
interface HostAccount {
  readonly name: string;
  readonly uid: string;
  readonly home: string;
  readonly shell: string;
}

const probeFlags = {
  interactiveShell: '-ic',
  loginShell: '-lc',
  loginInteractiveShell: '-lic',
} as const;

/** A setting the driver can never express must not leave a partly launched pod. */
function requireSupportedSettings(driver: BareDriver, request: ParsedApplyRequest): void {
  const supported = driver.capabilities();
  // Built-in names carry no meaning as extensions, so neither can vouch for the other.
  const { extensions = {}, ...builtin } = request;
  const requested: readonly (readonly [string, SettingRequest | undefined, boolean])[] = [
    ...Object.entries(builtin).map(
      ([name, setting]) => [name, setting, supported.includes(name)] as const,
    ),
    ...Object.entries(extensions).map(
      ([name, setting]) => [name, setting, name !== 'nice' && supported.includes(name)] as const,
    ),
  ];
  for (const [name, setting, expressible] of requested)
    if (setting && setting.action !== 'leave' && !expressible)
      throw new TypeError(`Unsupported bare template setting: ${name}`);
}

/** Run a fixed library command and require its complete, successful output. */
async function read(
  driver: BareDriver,
  name: string,
  argv: readonly string[],
  what: string,
): Promise<string> {
  const result = await driver.exec(name, argv);
  if (result.exitCode !== 0) throw providerError(`${what} failed`, result.stderr);
  return result.stdout.replace(/\n$/, '');
}

/** Observe the account that commands use, since a bare pod cannot select another one. */
async function hostAccount(driver: BareDriver, name: string): Promise<HostAccount> {
  const uid = await read(driver, name, ['/usr/bin/id', '-u'], 'Host user lookup');
  const entry = await read(
    driver,
    name,
    driver.kind === 'bare-macos' ? ['/usr/bin/id', '-P', uid] : ['/usr/bin/getent', 'passwd', uid],
    'Host account lookup',
  );
  // Both formats are passwd entries. macOS inserts class, change and expire fields.
  const fields = entry.split(':');
  const [account, , entryUid] = fields;
  const home = fields.at(-2);
  const shell = fields.at(-1);
  if (
    fields.length !== (driver.kind === 'bare-macos' ? 10 : 7) ||
    !account ||
    entryUid !== uid ||
    !home?.startsWith('/') ||
    !shell?.startsWith('/') ||
    entry.includes('\n')
  )
    throw providerError('Unrecognized host account entry', entry);
  return { name: account, uid, home, shell };
}

/** Run the account's startup files once and return the environment they export. */
async function probe(
  driver: BareDriver,
  name: string,
  account: HostAccount,
  mode: UserEnvProbe,
  env: Readonly<Record<string, string>>,
): Promise<Record<string, string>> {
  if (mode === 'none') return {};
  const shell = account.shell.split('/').at(-1) ?? '';
  if (!['sh', 'bash', 'dash', 'ash', 'ksh', 'zsh'].includes(shell))
    throw providerError('Unsupported probe shell', account.shell);
  const marker = randomUUID();
  const script = `printf %s ${marker}; /usr/bin/env -0; printf %s ${marker}`;
  const result = await driver.exec(name, [account.shell, probeFlags[mode], script], { env });
  if (result.exitCode !== 0) throw providerError('Shell probe failed', result.stderr);
  const probed = parseProbeOutput(result.stdout, marker);
  // These describe the probe's own shell process, not the account's environment.
  for (const key of ['_', 'SHLVL', 'OLDPWD']) Reflect.deleteProperty(probed, key);
  return probed;
}

/**
 * Create a stopped pod from the caller's folder, apply settings, start through
 * the driver's fence and run lifecycle stages in the pod's workspace. Named
 * commands within a stage run in parallel. A failure stops later stages, while
 * an observed interruption is recorded and allows them to continue. The driver
 * cannot attribute a signal that ends a command before it writes output, so
 * that command is a failure.
 *
 * Commands run on the host as the account behind the driver's executor, with
 * its full access and no isolation. `allowHostCommands` records the caller's
 * decision to trust the template. A declared `remoteUser` must be that account.
 *
 * Every stage runs once, here; ordinary starts do not replay postStartCommand.
 * The caller serializes lifecycle changes, bounds command lifetime through the
 * driver's executor, and owns cleanup after any failure. A lost acknowledgement
 * is reported as a failed step although the command may have run.
 * Invalid options and unsupported settings throw before the node is contacted.
 * @beta
 */
export async function launchBareTemplate(
  driver: BareDriver,
  plan: BareTemplatePlan,
  name: string,
  options: BareTemplateLaunchOptions,
): Promise<TemplateLaunchResult> {
  if (!isBareTemplate(plan)) throw new TypeError('Expected a parsed bare template');
  const { folder, allowHostCommands, probeWhenOmitted, create } = options;
  validateBarePath(folder);
  const mode = plan.userEnvProbe ?? probeWhenOmitted;
  const hasHooks = Object.keys(plan.hooks).length > 0;
  // Untyped callers must not authorize host execution with a merely truthy value.
  if (hasHooks && (allowHostCommands as unknown) !== true)
    throw new TypeError('Template commands run on the host and require allowHostCommands');
  if (hasHooks && mode !== 'none' && (typeof mode !== 'string' || !Object.hasOwn(probeFlags, mode)))
    throw new TypeError('Template omits userEnvProbe; supply a valid probeWhenOmitted');
  if (plan.settings) requireSupportedSettings(driver, plan.settings);

  const steps: TemplateStep[] = [];
  let applyResult: ParsedApplyResult | undefined;
  const run = async (
    kind: 'create' | 'apply' | 'start' | 'user',
    operation: () => Promise<void>,
  ): Promise<boolean> => {
    let failure: { error: string; providerDiagnostic: string } | undefined;
    try {
      await operation();
    } catch (error) {
      failure = {
        error: 'Template step failed',
        providerDiagnostic: providerDiagnosticText(error),
      };
    }
    steps.push({
      kind,
      status: failure ? 'failed' : 'ok',
      ...failure,
      ...(kind === 'apply' && applyResult ? { applyResult } : {}),
    });
    return failure === undefined;
  };
  const result = (): TemplateLaunchResult => ({
    steps,
    ...(applyResult === undefined ? {} : { applyResult }),
  });

  if (!(await run('create', () => driver.create(folder, name, create)))) return result();
  const { settings } = plan;
  if (
    settings &&
    !(await run('apply', async () => {
      applyResult = await driver.apply(name, settings);
      if (!isApplyResultForRequest(applyResult, settings))
        throw new Error('Incomplete apply result');
      const outcomes: readonly (SettingResult | undefined)[] = [
        applyResult.memoryMax,
        applyResult.cpuWeight,
        applyResult.nice,
        ...Object.values(applyResult.extensions ?? {}),
      ];
      if (
        outcomes.some(
          (outcome) =>
            outcome && outcome.status !== 'enforced' && outcome.status !== 'configured-only',
        )
      )
        throw new Error('Settings were not applied');
    }))
  )
    return result();
  if (!(await run('start', () => driver.start(name)))) return result();
  if (!hasHooks && plan.remoteUser === undefined) return result();

  let env: Readonly<Record<string, string>> = {};
  const prepared = await run('user', async () => {
    const account = await hostAccount(driver, name);
    if (
      plan.remoteUser !== undefined &&
      plan.remoteUser !== account.name &&
      plan.remoteUser !== account.uid
    )
      throw new Error('remoteUser is not the host user, and a bare pod cannot switch users');
    if (!hasHooks || mode === undefined) return;
    const base = {
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: account.home,
      USER: account.name,
      LOGNAME: account.name,
      SHELL: account.shell,
      // Empty means unset to locale lookup, so a driver default cannot force the C locale.
      LC_ALL: '',
    };
    env = {
      ...base,
      ...(await probe(driver, name, account, mode, base)),
      ...plan.remoteEnv,
    };
  });
  if (!prepared) return result();

  for (const hook of templateHooks) {
    const value = plan.hooks[hook];
    if (value === undefined) continue;
    const commands: [string | undefined, string | readonly string[]][] =
      typeof value === 'string' || Array.isArray(value)
        ? [[undefined, value as string | readonly string[]]]
        : Object.entries(value);
    const outcomes = await Promise.all(
      commands.map(async ([member, item]): Promise<TemplateStep> => {
        const position = {
          kind: 'hook',
          hook,
          ...(member === undefined ? {} : { member }),
        } as const;
        const command = typeof item === 'string' ? ['/bin/sh', '-c', '--', item] : item;
        try {
          const { exitCode, signal, stdout, stderr }: ExecResult = await driver.exec(
            name,
            command,
            { env },
          );
          return { ...position, command, exitCode, signal, stdout, stderr };
        } catch (error) {
          return {
            ...position,
            error: 'Host command failed',
            providerDiagnostic: providerDiagnosticText(error),
          };
        }
      }),
    );
    steps.push(...outcomes);
    // An interrupted command ends its own stage only, as in container templates.
    if (
      outcomes.some(
        (outcome) =>
          !('exitCode' in outcome) ||
          (outcome.exitCode !== 0 && outcome.exitCode !== 130 && outcome.signal !== 'SIGINT'),
      )
    )
      break;
  }
  return result();
}
