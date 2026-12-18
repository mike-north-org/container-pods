/** Parse the supported devcontainer subset into an explicit LXD launch plan. */
import { parseTree, type Node, type ParseError } from 'jsonc-parser';
import { parseApplyRequest, type ParsedApplyRequest, type ParseResult } from './settings.js';
import type { ParsedApplyResult } from './settings.js';
import type { ExecResult } from './exec.js';

/** A bind mount from the node into the container. */
export interface TemplateMount {
  readonly source: string;
  readonly target: string;
  readonly readonly?: boolean;
}
/** A shell command, argv, or named commands in JSON property order. */
export type TemplateCommand =
  string | readonly string[] | Readonly<Record<string, string | readonly string[]>>;
/** Validated template and the top-level keys outside this implementation's scope. */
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
    ])
      if (Object.hasOwn(input, key)) throw new TypeError(`Unsupported template key: ${key}`);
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
          value.includes('\0')
        )
          throw new TypeError('Invalid containerEnv');
      output.containerEnv = Object.freeze(env);
    }
    if (Object.hasOwn(input, 'mounts')) {
      if (!Array.isArray(input.mounts)) throw new TypeError('Invalid mounts');
      output.mounts = Object.freeze(
        input.mounts.map((entry: unknown) => {
          const mount = object(entry);
          if (
            Object.keys(mount).some((key) => !['source', 'target', 'readonly'].includes(key)) ||
            typeof mount.source !== 'string' ||
            !mount.source.startsWith('/') ||
            typeof mount.target !== 'string' ||
            !mount.target.startsWith('/') ||
            /\p{Cc}/u.test(mount.source + mount.target) ||
            (Object.hasOwn(mount, 'readonly') && typeof mount.readonly !== 'boolean')
          )
            throw new TypeError('Invalid bind mount');
          return Object.freeze(mount);
        }),
      );
    }
    for (const key of ['onCreateCommand', 'postCreateCommand', 'postStartCommand'])
      if (Object.hasOwn(input, key)) output[key] = command(input[key]);
    if (Object.hasOwn(input, 'customizations')) {
      const customizations = object(input.customizations);
      if (Object.hasOwn(customizations, 'container-pods')) {
        const ours = object(customizations['container-pods']);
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
  launch(image: string, name: string): Promise<void>;
  addDiskDevice(name: string, device: string, mount: TemplateMount): Promise<void>;
  setMetadata(name: string, entries: Readonly<Record<string, string>>): Promise<void>;
  apply(name: string, request: ParsedApplyRequest): Promise<ParsedApplyResult>;
  exec(
    name: string,
    argv: readonly string[],
    settings?: { readonly env?: Readonly<Record<string, string>> },
  ): Promise<ExecResult>;
}
/** Each entry records an attempted step, including a command's exit status. */
export type TemplateStep =
  | {
      readonly kind: 'launch' | 'mount' | 'environment' | 'apply';
      readonly status: 'ok' | 'failed';
      readonly error?: string;
    }
  | {
      readonly kind: 'hook';
      readonly hook: string;
      readonly command: readonly string[];
      readonly exitCode: number | null;
      readonly signal: NodeJS.Signals | null;
      readonly stdout: string;
      readonly stderr: string;
    }
  | { readonly kind: 'hook'; readonly hook: string; readonly error: string };
/** The completed prefix of a template launch; an instance is never removed on failure. */
export interface TemplateLaunchResult {
  readonly steps: readonly TemplateStep[];
  readonly applyResult?: ParsedApplyResult;
}

/** Materialize a parsed template in order, stopping on the first failed operation. */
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
    kind: 'launch' | 'mount' | 'environment' | 'apply',
    operation: () => Promise<void>,
  ): Promise<boolean> => {
    try {
      await operation();
      steps.push({ kind, status: 'ok' });
      return true;
    } catch (error) {
      steps.push({
        kind,
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  };
  if (!(await run('launch', () => driver.launch(template.image, name)))) return result();
  for (const [index, mount] of (template.mounts ?? []).entries())
    if (
      !(await run('mount', () =>
        driver.addDiskDevice(name, `template-mount-${String(index)}`, mount),
      ))
    )
      return result();
  if (template.containerEnv) {
    const entries = Object.fromEntries(
      Object.entries(template.containerEnv).map(([key, value]) => [`environment.${key}`, value]),
    );
    if (!(await run('environment', () => driver.setMetadata(name, entries)))) return result();
  }
  if (template.settings) {
    const settings = template.settings;
    if (
      !(await run('apply', async () => {
        applyResult = await driver.apply(name, settings);
      }))
    )
      return result();
  }
  for (const hook of ['onCreateCommand', 'postCreateCommand', 'postStartCommand'] as const) {
    const value = template[hook];
    if (value === undefined) continue;
    const commands: (string | readonly string[])[] =
      typeof value === 'string' || Array.isArray(value)
        ? [value as string | readonly string[]]
        : Object.values(value);
    for (const item of commands) {
      const argv = typeof item === 'string' ? ['sh', '-c', item] : item;
      try {
        const execution = await driver.exec(
          name,
          argv,
          template.containerEnv ? { env: template.containerEnv } : {},
        );
        steps.push({ kind: 'hook', hook, command: argv, ...execution });
        if (execution.exitCode !== 0) return result();
      } catch (error) {
        steps.push({
          kind: 'hook',
          hook,
          error: error instanceof Error ? error.message : String(error),
        });
        return result();
      }
    }
  }
  return result();
}
