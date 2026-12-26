/** Parse the supported devcontainer subset into an explicit LXD launch plan. */
import {
  templateHooks,
  ignoredKeys,
  templateInput,
  object,
  rejectSubstitutions,
  mountObject,
  parseHooks,
  templateSettings,
} from './template-syntax.js';
export { templateHooks } from './template-syntax.js';
import { isApplyResultForRequest, type ParsedApplyRequest, type ParseResult } from './settings.js';
import type { ParsedApplyResult } from './settings.js';
import type { ExecResult } from './exec.js';
import { isMutationError, providerDiagnosticText, type MutationOutcome } from './mutation-error.js';
import { classifyInvocation } from './invocation-boundary.js';
import { randomUUID } from 'node:crypto';
import {
  guestCommand,
  parseRemoteOptions,
  prepareGuest,
  readGuestEnvironment,
  resolveGuestAccount,
  resolveGuestGroups,
  GuestPreparationError,
} from './template-probe.js';
import type { RemoteOptions, PreparedGuest } from './template-probe.js';
import { mountDevice, portDevice } from './lxd/template-config.js';

/** A bind mount from the node into the container. @public */
export interface TemplateMount {
  /** Node-local source path. */
  readonly source: string;
  /** Container destination path. */
  readonly target: string;
  /** Whether the mount denies writes. */
  readonly readonly?: boolean;
}
/** A shell command, argv, or named commands run in parallel within a stage. @public */
export type TemplateCommand =
  string | readonly string[] | Readonly<Record<string, string | readonly string[]>>;
declare const templateBrand: unique symbol;
/** A template describes exactly the launch effects; unsupported workspace effects are rejected and unrelated top-level keys are reported. Only `parseTemplate` produces one. @public */
export interface ParsedTemplate extends RemoteOptions {
  /** Marks values returned by `parseTemplate`; launch and convergence refuse any other object. */
  readonly [templateBrand]: true;
  /** Image selected for instance creation. */
  readonly image: string;
  /** Environment configured in the container. */
  readonly containerEnv?: Readonly<Record<string, string>>;
  /** Bind mounts configured before start. */
  readonly mounts?: readonly TemplateMount[];
  /** Ports exposed by proxy devices. */
  readonly forwardPorts?: readonly number[];
  /** Commands run during the creation stage. */
  readonly onCreateCommand?: TemplateCommand;
  /** Commands run during the content update stage. */
  readonly updateContentCommand?: TemplateCommand;
  /** Commands run after creation. */
  readonly postCreateCommand?: TemplateCommand;
  /** Commands run after the initial start. */
  readonly postStartCommand?: TemplateCommand;
  /** Commands run once during launch after the initial start. */
  readonly postAttachCommand?: TemplateCommand;
  /** Parser-owned requested resource settings. */
  readonly settings?: ParsedApplyRequest;
  /** Unrecognized top-level keys that had no launch effect. */
  readonly ignoredKeys: readonly string[];
}
/** Declaration presence survives parse-time defaults and accepted no-effect keys. */
const parsedTemplates = new WeakMap<ParsedTemplate, ReadonlySet<string>>();

/** Return declaration provenance only for an immutable parser-owned template. @internal */
export function templateDeclarations(template: ParsedTemplate): ReadonlySet<string> {
  const keys = parsedTemplates.get(template);
  if (!keys) throw new TypeError('Expected parsed template');
  return keys;
}

/** Properties that contribute to the launch plan or its settings. */
const honouredKeys: readonly string[] = [
  'image',
  'containerEnv',
  'forwardPorts',
  'remoteUser',
  'remoteEnv',
  'userEnvProbe',
  'updateRemoteUserUID',
  'mounts',
  ...templateHooks,
  'customizations',
];

/** Properties whose effects cannot be reproduced by this launch model. */
const refusedKeys: Readonly<Record<string, string>> = {
  build: 'changes the image',
  dockerFile: 'changes the image',
  dockerComposeFile: 'changes the image',
  features: 'changes the image',
  overrideFeatureInstallOrder: 'changes the image',
  service: 'changes the image',
  runServices: 'changes the image',
  workspaceMount: 'no local workspace is available',
  workspaceFolder: 'no local workspace is available',
  initializeCommand: 'local machine commands are not executed',
  runArgs: 'Docker CLI arguments have no exact LXD meaning',
  containerUser: 'init always runs as root',
  overrideCommand: 'LXD boots the image init',
  appPort:
    'Docker publishes to the guest network address, which the loopback proxy cannot reproduce; use forwardPorts',
  privileged: 'Docker security option has no exact LXD mapping',
  capAdd: 'Docker security option has no exact LXD mapping',
  securityOpt: 'Docker security option has no exact LXD mapping',
  init: 'Docker security or init option has no exact LXD mapping',
  hostRequirements: 'cannot verify node requirements',
};

/** Parse JSONC, reject unsupported effects, and report unrecognized top-level keys. @public */
export function parseTemplate(json: string): ParseResult<ParsedTemplate> {
  try {
    const input = templateInput(json);
    if (
      Object.hasOwn(input, 'updateRemoteUserUID') &&
      typeof input.updateRemoteUserUID !== 'boolean'
    )
      throw new TypeError('Invalid updateRemoteUserUID: expected a boolean');
    if (
      typeof input.remoteEnv === 'object' &&
      input.remoteEnv !== null &&
      !Array.isArray(input.remoteEnv) &&
      Object.values(input.remoteEnv).some((value) => value === null)
    )
      throw new TypeError('Unsupported template key: remoteEnv (cannot unset inherited variables)');
    for (const [key, reason] of Object.entries(refusedKeys))
      if (Object.hasOwn(input, key))
        throw new TypeError(`Unsupported template key: ${key} (${reason})`);
    for (const key of [
      'image',
      'containerEnv',
      'forwardPorts',
      'appPort',
      'remoteUser',
      'remoteEnv',
      'userEnvProbe',
      'mounts',
      'onCreateCommand',
      'updateContentCommand',
      'postCreateCommand',
      'postStartCommand',
      'postAttachCommand',
    ])
      if (Object.hasOwn(input, key)) rejectSubstitutions(input[key], key);
    if (
      typeof input.image !== 'string' ||
      !input.image ||
      input.image.startsWith('-') ||
      /\p{Cc}/u.test(input.image)
    )
      throw new TypeError('Invalid image: expected a nonempty image string');
    const output: Record<string, unknown> = { image: input.image, ...parseRemoteOptions(input) };
    if (Object.hasOwn(input, 'forwardPorts')) {
      if (!Array.isArray(input.forwardPorts))
        throw new TypeError('Invalid forwardPorts: expected an array');
      const ports = input.forwardPorts.map((entry: unknown) => {
        const match =
          typeof entry === 'string' ? /^(?:localhost|127\.0\.0\.1):([0-9]+)$/.exec(entry) : null;
        if (
          typeof entry === 'string' &&
          entry.includes(':') &&
          !/^(?:localhost|127\.0\.0\.1):/.test(entry)
        )
          throw new TypeError(
            'Invalid forwardPorts: forwarding to another host cannot be reproduced',
          );
        const port = typeof entry === 'number' ? entry : match ? Number(match[1]) : NaN;
        if (!Number.isInteger(port) || port < 1 || port > 65535)
          throw new TypeError(
            'Invalid forwardPorts: expected a localhost TCP port from 1 to 65535',
          );
        return port;
      });
      if (new Set(ports).size !== ports.length)
        throw new TypeError('Invalid forwardPorts: duplicate port');
      output.forwardPorts = Object.freeze(ports);
    }
    if (Object.hasOwn(input, 'containerEnv')) {
      const env = object(input.containerEnv, 'containerEnv');
      for (const [key, value] of Object.entries(env)) {
        if (value === '') throw new TypeError(`Invalid containerEnv ${key}: empty value`);
        if (typeof value === 'string' && /[\r\n]/.test(value))
          throw new TypeError(
            `Invalid containerEnv ${key}: LXC startup configuration is line-oriented`,
          );
        if (typeof value === 'string' && value.trim() !== value)
          throw new TypeError(
            `Invalid containerEnv ${key}: LXC trims whitespace in startup configuration`,
          );
        if (
          !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ||
          typeof value !== 'string' ||
          value.length === 0 ||
          value.includes('\0')
        )
          throw new TypeError(
            `Invalid containerEnv ${key}: expected a valid name and nonempty string without NUL`,
          );
      }
      output.containerEnv = Object.freeze(env);
    }
    if (Object.hasOwn(input, 'mounts')) {
      if (!Array.isArray(input.mounts)) throw new TypeError('Invalid mounts: expected an array');
      const mounts = input.mounts.map((entry: unknown) => {
        const mount = mountObject(entry);
        if (
          Object.keys(mount).some(
            (key) => !['type', 'source', 'target', 'readonly'].includes(key),
          ) ||
          mount.type !== 'bind' ||
          typeof mount.source !== 'string' ||
          !mount.source.startsWith('/') ||
          typeof mount.target !== 'string' ||
          !mount.target.startsWith('/') ||
          /\p{Cc}/u.test(mount.source + mount.target) ||
          (Object.hasOwn(mount, 'readonly') && typeof mount.readonly !== 'boolean')
        )
          throw new TypeError(
            'Invalid mounts: expected type bind, absolute source and target, and optional boolean readonly',
          );
        return Object.freeze({
          source: mount.source,
          target: mount.target,
          ...(Object.hasOwn(mount, 'readonly') ? { readonly: mount.readonly } : {}),
        });
      });
      const targets = new Set<string>();
      output.mounts = Object.freeze(
        mounts
          .reverse()
          .filter((mount) => {
            if (targets.has(mount.target)) return false;
            targets.add(mount.target);
            return true;
          })
          .reverse(),
      );
    }
    Object.assign(
      output,
      parseHooks(input, (program) => {
        if (program.includes('='))
          throw new TypeError(
            'argv[0] contains = and would be parsed as an environment assignment',
          );
      }),
    );
    let ignoredCustomizations = false;
    if (Object.hasOwn(input, 'customizations')) {
      const customizations = object(input.customizations, 'customizations');
      ignoredCustomizations = Object.keys(customizations).some((key) => key !== 'container-pods');
      if (Object.hasOwn(customizations, 'container-pods')) {
        const settings = templateSettings(customizations);
        if (settings) output.settings = settings;
      }
    }
    for (const key of Object.keys(input))
      if (!honouredKeys.includes(key) && !ignoredKeys.includes(key))
        throw new TypeError(
          `Unsupported template key: ${key} (not a devcontainer property this library recognises)`,
        );
    output.ignoredKeys = Object.freeze(
      Object.keys(input).filter(
        (key) =>
          ignoredKeys.includes(key) ||
          (key === 'customizations' && ignoredCustomizations) ||
          (key === 'updateRemoteUserUID' && input[key] === true),
      ),
    );
    const value = Object.freeze(output) as unknown as ParsedTemplate;
    parsedTemplates.set(value, new Set(Object.keys(input)));
    return { ok: true, value };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Invalid template' };
  }
}

/** Operations needed to materialize a template on an LXD instance. @public */
export interface TemplateDriver {
  /** Create a stopped instance from the selected image. */
  create(image: string, name: string): Promise<void>;
  /** Explicit capability for initial create options; legacy drivers may omit it. */
  createWithOptions?(
    image: string,
    name: string,
    options: import('./lxd-driver.js').LxdCreateOptions,
  ): Promise<void>;
  /** Start the configured instance. */
  start(name: string): Promise<void>;
  /** Configure a bind mount on the stopped instance. */
  addDiskDevice(name: string, device: string, mount: TemplateMount): Promise<void>;
  /** Configure a forwarded port when supported. */
  addProxyDevice?(name: string, device: string, port: number): Promise<void>;
  /** Read the instance's configured environment when supported. */
  getConfiguredEnvironment?(name: string): Promise<Readonly<Record<string, string>>>;
  /** Set the instance environment before start. */
  setEnvironment(name: string, entries: Readonly<Record<string, string>>): Promise<void>;
  /** Apply parser-owned settings and return their outcomes. */
  apply(name: string, request: ParsedApplyRequest): Promise<ParsedApplyResult>;
  /** Execute a guest command and return its termination evidence. */
  exec(
    name: string,
    argv: readonly string[],
    options?: {
      /** Cancel the guest command observation. */
      signal?: AbortSignal;
      /** Guest working directory. */
      cwd?: string;
    },
  ): Promise<ExecResult>;
  /** Execute a guest command with a terminal when supported. */
  execTerminal?(
    name: string,
    argv: readonly string[],
    options?: {
      /** Guest working directory. */
      cwd?: string;
    },
  ): Promise<ExecResult>;
}
/** Options affecting the stopped creation step only. @public */
export interface TemplateLaunchOptions {
  /** Initial LXD configuration and cancellation. */
  readonly create?: import('./lxd-driver.js').LxdCreateOptions;
}
/** Each entry records an attempted step, including a command's exit status. @public */
export type TemplateStep =
  | {
      /** Launch stage that was attempted. */
      readonly kind: 'create' | 'start' | 'mount' | 'proxy' | 'environment' | 'apply' | 'user';
      /** Whether the stage succeeded. */
      readonly status: 'ok' | 'failed';
      /** Failure description, when the stage failed. */
      readonly error?: string;
      /**
       * Dispatch evidence for a classified mutation failure. An omitted value on
       * a failed stage means unclassified, not that the stage had no effect.
       */
      readonly outcome?: MutationOutcome;
      /** Untrusted provider output that can include submitted configuration. */
      readonly providerDiagnostic?: string;
      /** Device name associated with a mount or proxy stage. */
      readonly device?: string;
      /** Parsed setting outcomes from the apply stage. */
      readonly applyResult?: ParsedApplyResult;
    }
  | {
      /** Records a completed hook command. */
      readonly kind: 'hook';
      /** Template hook that ran. */
      readonly hook: string;
      /** Named member within a parallel hook, when applicable. */
      readonly member?: string;
      /** Guest command arguments. */
      readonly command: readonly string[];
      /** Exit status, or null when terminated by a signal. */
      readonly exitCode: number | null;
      /** Terminating signal, or null after an ordinary exit. */
      readonly signal: NodeJS.Signals | null;
      /** Captured standard output. */
      readonly stdout: string;
      /** Captured standard error. */
      readonly stderr: string;
    }
  | {
      /** Records a hook that could not execute. */
      readonly kind: 'hook';
      /** Template hook that failed to execute. */
      readonly hook: string;
      /** Named member within a parallel hook, when applicable. */
      readonly member?: string;
      /** Failure description. */
      readonly error: string;
      /** Evidence of whether the hook was dispatched. */
      readonly outcome: MutationOutcome;
      /** Untrusted provider output that can include submitted configuration. */
      readonly providerDiagnostic?: string;
    };
/** The completed prefix of a template launch; an instance is never removed on failure. @public */
export interface TemplateLaunchResult {
  /** Attempted steps in execution order. */
  readonly steps: readonly TemplateStep[];
  /** Settings outcomes when the apply stage was reached. */
  readonly applyResult?: ParsedApplyResult;
}

/**
 * Create and configure a stopped instance before the fenced start and hooks.
 * Nothing runs inside the instance until mounts, environment and settings are
 * in place. Only enforced or configured-only settings permit start;
 * configured-only means stored without observed enforcement and can continue.
 * Named hook members run concurrently. A failure stops later stages; a numeric
 * interrupt exit allows them to continue, while an unobserved exit stops them.
 * Hooks run in the remote user's home; workspaceFolder is not supported.
 * The caller owns cleanup after any failure. postStartCommand runs only here,
 * not on subsequent ordinary starts.
 * A busy forwarded port causes the LXD start to fail; the error is recorded
 * on the start step and no hook is run.
 * @public
 */
export async function launchTemplate(
  driver: TemplateDriver,
  template: ParsedTemplate,
  name: string,
  options?: TemplateLaunchOptions,
): Promise<TemplateLaunchResult> {
  templateDeclarations(template);
  // Keep the dispatch and its disclosure boundary tied to the same options.
  const createOptions = options?.create;
  // Only this library-owned sentinel identifies a missing capability safely.
  const unsupportedCreate = new Error('Create options are not supported by this driver');
  const unsupportedProxy = new Error('Proxy devices are not supported by this driver');
  const steps: TemplateStep[] = [];
  let applyResult: ParsedApplyResult | undefined;
  let preparingHooks = false;
  const result = (): TemplateLaunchResult => ({
    steps,
    ...(applyResult === undefined ? {} : { applyResult }),
  });
  const run = async (
    kind: 'create' | 'start' | 'mount' | 'proxy' | 'environment' | 'apply' | 'user',
    operation: () => Promise<void>,
    device?: string,
  ): Promise<boolean> => {
    try {
      await operation();
      steps.push({
        kind,
        status: 'ok',
        ...(device ? { device } : {}),
        ...(kind === 'apply' && applyResult ? { applyResult } : {}),
      });
      return true;
    } catch (error) {
      steps.push({
        kind,
        ...(device ? { device } : {}),
        ...(kind === 'apply' && applyResult ? { applyResult } : {}),
        status: 'failed',
        error: preparingHooks
          ? 'Guest hook preparation failed'
          : kind === 'create' && createOptions !== undefined
            ? error === unsupportedCreate
              ? 'Create options are not supported by this driver'
              : 'Creation with options failed'
            : 'Template step failed',
        ...(preparingHooks || error === unsupportedCreate || error === unsupportedProxy
          ? { outcome: 'not-applied' as const }
          : kind !== 'user' && isMutationError(error)
            ? { outcome: error.outcome }
            : {}),
        ...(preparingHooks
          ? error instanceof GuestPreparationError
            ? { providerDiagnostic: error.message }
            : {}
          : { providerDiagnostic: providerDiagnosticText(error) }),
      });
      return false;
    }
  };
  if (
    !(await run('create', async () => {
      if (createOptions !== undefined) {
        const createWithOptions = driver.createWithOptions?.bind(driver);
        if (!createWithOptions) throw unsupportedCreate;
        await createWithOptions(template.image, name, createOptions);
      } else await driver.create(template.image, name);
    }))
  )
    return result();
  for (const port of template.forwardPorts ?? []) {
    const device = portDevice(port);
    if (
      !(await run(
        'proxy',
        async () => {
          if (!driver.addProxyDevice) throw unsupportedProxy;
          await driver.addProxyDevice(name, device, port);
        },
        device,
      ))
    )
      return result();
  }
  for (const [index, mount] of (template.mounts ?? []).entries())
    if (
      !(await run(
        'mount',
        () => driver.addDiskDevice(name, mountDevice(index), mount),
        mountDevice(index),
      ))
    )
      return result();
  if (template.containerEnv) {
    if (!(await run('environment', () => driver.setEnvironment(name, template.containerEnv ?? {}))))
      return result();
  }
  if (template.settings) {
    const settings = template.settings;
    if (
      !(await run('apply', async () => {
        applyResult = await driver.apply(name, settings);
        if (!isApplyResultForRequest(applyResult, settings))
          throw new Error('Incomplete apply result');
        const values = [
          applyResult.memoryMax,
          applyResult.cpuWeight,
          applyResult.nice,
          ...Object.values(applyResult.extensions ?? {}),
        ];
        if (
          values.some(
            (outcome) =>
              outcome !== undefined &&
              outcome.status !== 'enforced' &&
              outcome.status !== 'configured-only',
          )
        )
          throw new Error('Settings were not applied');
      }))
    )
      return result();
  }
  if (!(await run('start', () => driver.start(name)))) return result();
  let prepared: PreparedGuest | undefined;
  const hasHooks = templateHooks.some((key) => Object.hasOwn(template, key));
  if (!hasHooks && template.remoteUser !== undefined) {
    if (
      !(await run('user', async () => {
        await resolveGuestAccount(driver.exec.bind(driver), name, template.remoteUser ?? 'root');
      }))
    )
      return result();
  }
  if (hasHooks) {
    preparingHooks = true;
    if (
      !(await run('user', async () => {
        if (!driver.getConfiguredEnvironment)
          throw new Error('Configured guest environment is unavailable');
        const configured = await driver.getConfiguredEnvironment(name);
        const base = await readGuestEnvironment(driver.exec.bind(driver), name);
        prepared = await prepareGuest(
          driver.exec.bind(driver),
          name,
          template.remoteUser ?? 'root',
          template.userEnvProbe,
          base,
          template.remoteEnv ?? {},
          randomUUID(),
          configured,
        );
      }))
    )
      return result();
    preparingHooks = false;
  }
  for (const hook of templateHooks) {
    const value = template[hook];
    if (value === undefined) continue;
    const commands: [string | undefined, string | readonly string[]][] =
      typeof value === 'string' || Array.isArray(value)
        ? [[undefined, value as string | readonly string[]]]
        : Object.entries(value);
    const outcomes = await Promise.all(
      commands.map(async ([member, item]): Promise<TemplateStep> => {
        const argv = typeof item === 'string' ? ['/bin/sh', '-c', item] : item;
        try {
          return await classifyInvocation('template.hook', async (boundary) => {
            if (!prepared) throw new Error('Guest environment is unavailable');
            const execTerminal = driver.execTerminal?.bind(driver);
            if (!execTerminal) throw new Error('Terminal guest execution is unavailable');
            const resolved = await resolveGuestAccount(
              driver.exec.bind(driver),
              name,
              template.remoteUser ?? 'root',
            );
            const groups = resolveGuestGroups(driver.exec.bind(driver), name, resolved);
            const command = guestCommand(
              { ...resolved, groups },
              argv,
              prepared.implicitHome
                ? { ...prepared.environment, HOME: resolved.home }
                : prepared.environment,
            );
            const execution = await boundary.dispatch(() => execTerminal(name, command));
            if (execution.exitCode === null) throw new Error('Guest hook exit unavailable');
            return {
              kind: 'hook',
              hook,
              ...(member === undefined ? {} : { member }),
              command: argv,
              ...execution,
            };
          });
        } catch (error) {
          return {
            kind: 'hook',
            hook,
            ...(member === undefined ? {} : { member }),
            error: 'Guest hook failed',
            outcome: isMutationError(error) ? error.outcome : 'indeterminate',
          };
        }
      }),
    );
    steps.push(...outcomes);
    // A numeric interrupt exit retains the existing lifecycle continuation behavior.
    // https://github.com/devcontainers/cli/blob/main/src/spec-common/injectHeadless.ts#L490-L505
    if (
      outcomes.some(
        (outcome) =>
          !('exitCode' in outcome) ||
          (outcome.exitCode !== 0 && outcome.exitCode !== 130 && outcome.signal !== 'SIGINT'),
      )
    )
      return result();
  }
  return result();
}
