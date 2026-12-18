/** Parse the supported devcontainer subset into an explicit LXD launch plan. */
import { parseTree, type Node, type ParseError } from 'jsonc-parser';
import {
  isApplyResultForRequest,
  parseApplyRequest,
  type ParsedApplyRequest,
  type ParseResult,
} from './settings.js';
import type { ParsedApplyResult } from './settings.js';
import type { ExecResult } from './exec.js';

/** A bind mount from the node into the container. */
export interface TemplateMount {
  readonly source: string;
  readonly target: string;
  readonly readonly?: boolean;
}
/** A shell command, argv, or named commands run in parallel within a stage. */
export type TemplateCommand =
  string | readonly string[] | Readonly<Record<string, string | readonly string[]>>;
/** A template describes exactly the launch effects; unsupported workspace effects are rejected and unrelated top-level keys are reported. */
export interface ParsedTemplate {
  readonly image: string;
  readonly containerEnv?: Readonly<Record<string, string>>;
  readonly mounts?: readonly TemplateMount[];
  readonly onCreateCommand?: TemplateCommand;
  readonly postCreateCommand?: TemplateCommand;
  readonly postStartCommand?: TemplateCommand;
  readonly settings?: ParsedApplyRequest;
  readonly ignoredKeys: readonly string[];
}
const parsedTemplates = new WeakSet<object>();

/** JSONC objects with duplicate keys cannot express an unambiguous plan. */
function decode(node: Node): unknown {
  if (node.type === 'object') {
    const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const property of node.children ?? []) {
      const key = property.children?.[0]?.value as unknown;
      const value = property.children?.[1];
      if (typeof key !== 'string' || !value || Object.hasOwn(result, key))
        throw new TypeError('Duplicate or invalid key');
      result[key] = decode(value);
    }
    return result;
  }
  if (node.type === 'array') return (node.children ?? []).map(decode);
  return node.value as unknown;
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new TypeError('Expected object');
  return value as Record<string, unknown>;
}

/** Supported fields must not retain unresolved devcontainer variables. */
function rejectSubstitutions(value: unknown): void {
  if (typeof value === 'string' && value.includes('${'))
    throw new TypeError('Unsupported substitution');
  if (Array.isArray(value)) for (const entry of value) rejectSubstitutions(entry);
  else if (typeof value === 'object' && value !== null)
    for (const [key, entry] of Object.entries(value)) {
      rejectSubstitutions(key);
      rejectSubstitutions(entry);
    }
}

/** Normalize the standard bind string into the same fields as an object mount. */
function mountObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'string') return object(value);
  const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const fields: string[] = [];
  let field = '';
  let quoted = false;
  let closed = false;
  for (let index = 0; index < value.length; index++) {
    const char = value.charAt(index);
    if (quoted) {
      if (char === '"' && value[index + 1] === '"') {
        field += '"';
        index++;
      } else if (char === '"') {
        quoted = false;
        closed = true;
      } else field += char;
    } else if (char === ',') {
      fields.push(field);
      field = '';
      closed = false;
    } else if (char === '"' && !field && !closed) quoted = true;
    else if (char === '"' || closed) throw new TypeError('Invalid mount CSV');
    else field += char;
  }
  if (quoted) throw new TypeError('Invalid mount CSV');
  fields.push(field);
  for (const field of fields) {
    const separator = field.indexOf('=');
    const original = (separator < 0 ? field : field.slice(0, separator)).toLowerCase();
    const key =
      (
        { src: 'source', dst: 'target', destination: 'target', ro: 'readonly' } as Record<
          string,
          string
        >
      )[original] ?? original;
    if (!key || Object.hasOwn(result, key)) throw new TypeError('Invalid bind mount');
    const entry = separator < 0 ? undefined : field.slice(separator + 1);
    if (key === 'readonly') {
      if (entry === undefined || ['1', 't', 'T', 'true', 'TRUE', 'True'].includes(entry))
        result[key] = true;
      else if (['0', 'f', 'F', 'false', 'FALSE', 'False'].includes(entry)) result[key] = false;
      else throw new TypeError('Invalid readonly value');
    } else result[key] = key === 'type' ? entry?.toLowerCase() : entry;
  }
  if (result.type !== 'bind') throw new TypeError('Expected bind mount');
  return result;
}

function command(value: unknown, nested = false): TemplateCommand {
  if (typeof value === 'string' && value.length > 0 && !value.includes('\0')) return value;
  if (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (entry: unknown): entry is string => typeof entry === 'string' && !entry.includes('\0'),
    ) &&
    typeof value[0] === 'string' &&
    value[0].length > 0
  )
    return Object.freeze<string[]>([...value]);
  if (!nested && typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const result: Record<string, string | readonly string[]> = Object.create(null) as Record<
      string,
      string | readonly string[]
    >;
    for (const [key, entry] of Object.entries(value))
      result[key] = command(entry, true) as string | readonly string[];
    if (!Object.keys(result).length) throw new TypeError('Empty command object');
    return Object.freeze(result);
  }
  throw new TypeError('Invalid lifecycle command');
}

/** Parse JSONC, reject unsupported effects, and report unrecognized top-level keys. */
export function parseTemplate(json: string): ParseResult<ParsedTemplate> {
  try {
    const errors: ParseError[] = [];
    const tree = parseTree(json, errors, { allowTrailingComma: true });
    if (!tree || errors.length) throw new TypeError('Invalid JSONC');
    const input = object(decode(tree));
    for (const key of [
      'build',
      'dockerFile',
      'dockerComposeFile',
      'features',
      'service',
      'runServices',
      'workspaceMount',
      'workspaceFolder',
      'updateContentCommand',
      'initializeCommand',
      'runArgs',
      'containerUser',
      'remoteUser',
      'overrideCommand',
      'forwardPorts',
      'appPort',
      'privileged',
      'capAdd',
      'securityOpt',
      'init',
      'remoteEnv',
      'userEnvProbe',
      'waitFor',
      'overrideFeatureInstallOrder',
      'hostRequirements',
      'secrets',
    ])
      if (Object.hasOwn(input, key)) throw new TypeError(`Unsupported template key: ${key}`);
    for (const key of [
      'image',
      'containerEnv',
      'mounts',
      'onCreateCommand',
      'postCreateCommand',
      'postStartCommand',
    ])
      if (Object.hasOwn(input, key)) rejectSubstitutions(input[key]);
    if (
      typeof input.image !== 'string' ||
      !input.image ||
      input.image.startsWith('-') ||
      /\p{Cc}/u.test(input.image)
    )
      throw new TypeError('Invalid image');
    const output: Record<string, unknown> = { image: input.image };
    if (Object.hasOwn(input, 'containerEnv')) {
      const env = object(input.containerEnv);
      for (const [key, value] of Object.entries(env))
        if (
          !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ||
          typeof value !== 'string' ||
          value.length === 0 ||
          value.includes('\0')
        )
          throw new TypeError('Invalid containerEnv');
      output.containerEnv = Object.freeze(env);
    }
    if (Object.hasOwn(input, 'mounts')) {
      if (!Array.isArray(input.mounts)) throw new TypeError('Invalid mounts');
      output.mounts = Object.freeze(
        input.mounts.map((entry: unknown) => {
          const mount = mountObject(entry);
          if (
            Object.keys(mount).some(
              (key) => !['type', 'source', 'target', 'readonly'].includes(key),
            ) ||
            (Object.hasOwn(mount, 'type') && mount.type !== 'bind') ||
            typeof mount.source !== 'string' ||
            !mount.source.startsWith('/') ||
            typeof mount.target !== 'string' ||
            !mount.target.startsWith('/') ||
            /\p{Cc}/u.test(mount.source + mount.target) ||
            (Object.hasOwn(mount, 'readonly') && typeof mount.readonly !== 'boolean')
          )
            throw new TypeError('Invalid bind mount');
          return Object.freeze({
            source: mount.source,
            target: mount.target,
            ...(Object.hasOwn(mount, 'readonly') ? { readonly: mount.readonly } : {}),
          });
        }),
      );
    }
    for (const key of ['onCreateCommand', 'postCreateCommand', 'postStartCommand'])
      if (Object.hasOwn(input, key)) output[key] = command(input[key]);
    if (Object.hasOwn(input, 'customizations')) {
      const customizations = object(input.customizations);
      if (Object.hasOwn(customizations, 'container-pods')) {
        const ours = object(customizations['container-pods']);
        rejectSubstitutions(ours);
        if (Object.keys(ours).some((key) => key !== 'settings'))
          throw new TypeError('Unknown container-pods customization');
        if (Object.hasOwn(ours, 'settings')) {
          const settings = parseApplyRequest(ours.settings);
          if (!settings.ok) throw new TypeError(`Invalid settings: ${settings.error}`);
          output.settings = settings.value;
        }
      }
    }
    const known = [
      'image',
      'containerEnv',
      'mounts',
      'onCreateCommand',
      'postCreateCommand',
      'postStartCommand',
      'customizations',
    ];
    output.ignoredKeys = Object.freeze(Object.keys(input).filter((key) => !known.includes(key)));
    const value = Object.freeze(output) as unknown as ParsedTemplate;
    parsedTemplates.add(value);
    return { ok: true, value };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Invalid template' };
  }
}

/** Operations needed to materialize a template on an LXD instance. */
export interface TemplateDriver {
  create(image: string, name: string): Promise<void>;
  start(name: string): Promise<void>;
  addDiskDevice(name: string, device: string, mount: TemplateMount): Promise<void>;
  setEnvironment(name: string, entries: Readonly<Record<string, string>>): Promise<void>;
  apply(name: string, request: ParsedApplyRequest): Promise<ParsedApplyResult>;
  exec(name: string, argv: readonly string[]): Promise<ExecResult>;
}
/** Each entry records an attempted step, including a command's exit status. */
export type TemplateStep =
  | {
      readonly kind: 'create' | 'start' | 'mount' | 'environment' | 'apply';
      readonly status: 'ok' | 'failed';
      readonly error?: string;
      readonly device?: string;
      readonly applyResult?: ParsedApplyResult;
    }
  | {
      readonly kind: 'hook';
      readonly hook: string;
      readonly member?: string;
      readonly command: readonly string[];
      readonly exitCode: number | null;
      readonly signal: NodeJS.Signals | null;
      readonly stdout: string;
      readonly stderr: string;
    }
  | {
      readonly kind: 'hook';
      readonly hook: string;
      readonly member?: string;
      readonly error: string;
    };
/** The completed prefix of a template launch; an instance is never removed on failure. */
export interface TemplateLaunchResult {
  readonly steps: readonly TemplateStep[];
  readonly applyResult?: ParsedApplyResult;
}

/**
 * Create and configure a stopped instance before the fenced start and hooks.
 * Nothing runs inside the instance until mounts, environment and settings are
 * in place. Only enforced or configured-only settings permit start;
 * configured-only means stored without observed enforcement and can continue.
 * Named hook members run concurrently, and a failed member stops later stages.
 * The caller owns cleanup after any failure. postStartCommand runs only here,
 * not on subsequent ordinary starts.
 */
export async function launchTemplate(
  driver: TemplateDriver,
  template: ParsedTemplate,
  name: string,
): Promise<TemplateLaunchResult> {
  if (!parsedTemplates.has(template)) throw new TypeError('Expected parsed template');
  const steps: TemplateStep[] = [];
  let applyResult: ParsedApplyResult | undefined;
  const result = (): TemplateLaunchResult => ({
    steps,
    ...(applyResult === undefined ? {} : { applyResult }),
  });
  const run = async (
    kind: 'create' | 'start' | 'mount' | 'environment' | 'apply',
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
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  };
  if (!(await run('create', () => driver.create(template.image, name)))) return result();
  for (const [index, mount] of (template.mounts ?? []).entries())
    if (
      !(await run(
        'mount',
        () => driver.addDiskDevice(name, `template-mount-${String(index)}`, mount),
        `template-mount-${String(index)}`,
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
  for (const hook of ['onCreateCommand', 'postCreateCommand', 'postStartCommand'] as const) {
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
          const execution = await driver.exec(name, argv);
          return {
            kind: 'hook',
            hook,
            ...(member === undefined ? {} : { member }),
            command: argv,
            ...execution,
          };
        } catch (error) {
          return {
            kind: 'hook',
            hook,
            ...(member === undefined ? {} : { member }),
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }),
    );
    steps.push(...outcomes);
    if (outcomes.some((outcome) => !('exitCode' in outcome) || outcome.exitCode !== 0))
      return result();
  }
  return result();
}
