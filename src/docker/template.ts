/** Docker devcontainer planning has no node, executor or ambient filesystem access. */
import { posix } from 'node:path';
import type { TemplateCommand, TemplateMount } from '../template.js';
import type { UserEnvProbe } from '../template-probe.js';
import { parseApplyRequest, type ParsedApplyRequest, type ParseResult } from '../settings.js';
import {
  ignoredKeys,
  mountObject,
  object,
  parseHooks,
  rejectSubstitutions,
  templateHooks,
  templateInput,
} from '../template-syntax.js';
import { ambiguousHubImage, ambiguousImageMessage, classifyImage } from './image-reference.js';

/** Frozen Docker launch intent. Parsing grants no access to the node, binds or build inputs.
 * @beta
 */
export interface DockerTemplatePlan {
  /** Local image selector or local build paths relative to the config directory. */
  readonly source:
    | {
        /** Select a preloaded image. */
        readonly kind: 'image';
        /** Explicit local tag, named digest or full image ID. No implicit pull. */
        readonly image: string;
      }
    | {
        /** Request an independently authorized build. */
        readonly kind: 'build';
        /** Config-relative Dockerfile path inside the selected context. */
        readonly dockerfile: string;
        /** Config-relative context, defaulting to the Dockerfile's directory. */
        readonly context: string;
      };
  /** Literal container environment, including empty values. */
  readonly containerEnv: Readonly<Record<string, string>>;
  /** Overlay applied after the selected hook user's environment probe. */
  readonly remoteEnv: Readonly<Record<string, string>>;
  /** User for PID 1 and default exec. Omission preserves the image choice. */
  readonly containerUser?: string;
  /** Hook user override. Omission selects the effective container user. */
  readonly remoteUser?: string;
  /** Probe mode for hook execution. */
  readonly userEnvProbe: UserEnvProbe;
  /** No local identity synchronization is available. */
  readonly updateRemoteUserUID: false;
  /** The devcontainer idle command replaces the image command. */
  readonly overrideCommand: true;
  /** Only true requests init. False leaves the daemon configuration in effect. */
  readonly init: boolean;
  /** Nonrecursive bind requests requiring independent source and target authorization. */
  readonly mounts: readonly TemplateMount[];
  /** Nonempty stages in lifecycle order. Named commands within a stage are parallel. */
  readonly hooks: Readonly<
    Partial<
      Record<
        | 'onCreateCommand'
        | 'updateContentCommand'
        | 'postCreateCommand'
        | 'postStartCommand'
        | 'postAttachCommand',
        TemplateCommand
      >
    >
  >;
  /** Parser-owned request. Support and enforcement require separate observations. */
  readonly settings?: ParsedApplyRequest;
  /** Explicit active top-level declarations in input order. */
  readonly honouredKeys: readonly string[];
  /** Inactive declarations and qualified customization names for other tools. */
  readonly ignoredKeys: readonly string[];
}

const plans = new WeakSet<DockerTemplatePlan>();
/** Copies cannot attest that all nested effects passed Docker validation. @internal */
export function isDockerTemplate(value: unknown): value is DockerTemplatePlan {
  return typeof value === 'object' && value !== null && plans.has(value as DockerTemplatePlan);
}

const active = [
  'image',
  'build',
  'dockerFile',
  'context',
  'containerEnv',
  'containerUser',
  'remoteEnv',
  'remoteUser',
  'userEnvProbe',
  'updateRemoteUserUID',
  'overrideCommand',
  'init',
  'mounts',
  ...templateHooks,
];
const refusals = new Map<string, string>([
  ['features', 'Feature resolution and installation are unavailable'],
  ['overrideFeatureInstallOrder', 'Feature installation is unavailable'],
  ['dockerComposeFile', 'only a single container is supported'],
  ['service', 'Compose services are unavailable'],
  ['runServices', 'Compose services are unavailable'],
  ['workspaceMount', 'no local workspace is available'],
  ['workspaceFolder', 'no local workspace is available'],
  ['appPort', 'direct routing isolation cannot be verified'],
  ['forwardPorts', 'port publishing cannot tunnel to guest loopback'],
  ['initializeCommand', 'host execution is unavailable'],
  ['privileged', 'privileged execution is unavailable'],
  ['capAdd', 'additional capabilities are unavailable'],
  ['securityOpt', 'security overrides are unavailable'],
  ['runArgs', 'arbitrary runtime arguments are unavailable'],
  ['hostRequirements', 'hardware admission is unavailable'],
]);

function refuse(key: string, reason: string): never {
  throw new TypeError(`Unsupported template key: ${key} (${reason})`);
}

/** Reject strings whose bytes would change or truncate at the Engine boundary. */
function literal(value: unknown, key: string): void {
  if (typeof value === 'string') rejectSubstitutions(value, key);
  if (typeof value === 'string' && (value.includes('\0') || /\p{Cs}/u.test(value)))
    refuse(key, 'expected Unicode text without NUL');
  if (value && typeof value === 'object')
    for (const [name, entry] of Object.entries(value)) {
      const path = Array.isArray(value) ? `${key}[${name}]` : `${key}.${name}`;
      literal(name, path);
      literal(entry, path);
    }
}

/** Leading parent components are relative to the config. Never resolve against the process cwd. */
function localPath(value: unknown, key: string, file = false) {
  if (
    typeof value !== 'string' ||
    !value ||
    value.startsWith('/') ||
    /[\\:\p{Cc}]/u.test(value) ||
    value.trim() !== value ||
    value.startsWith('~') ||
    (file && (value.endsWith('/') || ['.', '..'].includes(posix.basename(value))))
  )
    refuse(key, 'expected a relative local path');
  let descended = false;
  for (const part of value.split('/')) {
    if (part === '..' && descended) refuse(key, 'ambiguous parent traversal');
    if (part && part !== '.' && part !== '..') descended = true;
  }
  return posix.normalize(value).replace(/\/$/, '');
}

/** A context made solely of parents contains any file climbing at most that far.
 * For a named directory require an exact component prefix, independent of host paths.
 */
function insideContext(context: string, dockerfile: string) {
  const parents = context === '.' ? [] : context.split('/');
  if (parents.every((part) => part === '..')) {
    return !dockerfile.startsWith('../'.repeat(parents.length + 1));
  }
  return dockerfile.startsWith(context + '/');
}

/** Both build spellings describe one source and cannot refine an image selection. */
function source(input: Record<string, unknown>): DockerTemplatePlan['source'] {
  if ('image' in input) {
    for (const key of ['build', 'dockerFile', 'context'])
      if (key in input) refuse(key, 'cannot combine with image');
    if (ambiguousHubImage(input.image)) refuse('image', ambiguousImageMessage);
    if (typeof input.image !== 'string' || !classifyImage(input.image))
      refuse('image', 'expected a local tagged reference, named digest or full image ID');
    return Object.freeze({ kind: 'image', image: input.image });
  }
  const modern = 'build' in input;
  if (modern && ('dockerFile' in input || 'context' in input))
    refuse('build', 'cannot combine with legacy dockerFile or context');
  if (!modern && !('dockerFile' in input))
    refuse('image/build/dockerFile', 'expected exactly one source');
  const build = modern ? object(input.build, 'build') : input;
  if (modern)
    for (const key of Object.keys(build))
      if (key !== 'dockerfile' && key !== 'context')
        refuse('build.' + key, 'only dockerfile and context are supported');
  const dockerfile = localPath(
    modern ? build.dockerfile : build.dockerFile,
    modern ? 'build.dockerfile' : 'dockerFile',
    true,
  );
  const context =
    'context' in build
      ? localPath(build.context, modern ? 'build.context' : 'context')
      : posix.dirname(dockerfile);
  if (!insideContext(context, dockerfile))
    refuse(modern ? 'build.dockerfile' : 'dockerFile', 'must be inside context');
  return Object.freeze({ kind: 'build', dockerfile, context });
}

function environment(value: unknown, key: string) {
  const env: Record<string, string> = Object.create(null) as Record<string, string>;
  if (value !== undefined)
    for (const [name, v] of Object.entries(object(value, key))) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || typeof v !== 'string')
        refuse(key + '.' + name, 'expected portable names and literal strings without unsets');
      env[name] = v;
    }
  return Object.freeze(env);
}

function user(value: unknown, key: string) {
  if (
    typeof value !== 'string' ||
    value.split(':').length > 2 ||
    value
      .split(':')
      .some(
        (part) =>
          !/^(?:[a-z_][a-z0-9_-]*|[0-9]+)$/.test(part) ||
          (/^\d/.test(part) && Number(part) > 2147483647),
      )
  )
    refuse(key, 'expected a Linux account or UID with optional group or GID');
  return value;
}

/** Lexical disjointness is necessary but cannot establish stable node-side identity. */
function mounts(value: unknown) {
  const targets = new Map<string, TemplateMount>();
  if (value !== undefined && !Array.isArray(value)) refuse('mounts', 'expected an array');
  for (const [index, entry] of (value ?? []).entries()) {
    const location = `mounts[${String(index)}]`;
    if (typeof entry !== 'string') refuse(location, 'expected explicit bind strings');
    let m;
    try {
      m = mountObject(entry);
    } catch (error) {
      refuse(location, error instanceof Error ? error.message : 'invalid bind');
    }
    for (const key of Object.keys(m))
      if (!['type', 'source', 'target', 'readonly', 'bind-recursive'].includes(key))
        refuse(location + '.' + key, 'unsupported bind option');
    if (m['bind-recursive'] !== 'disabled') refuse(location, 'require bind-recursive=disabled');
    const path = (p: unknown): p is string =>
      typeof p === 'string' &&
      p.startsWith('/') &&
      !p.endsWith('/') &&
      !/\p{Cc}/u.test(p) &&
      posix.normalize(p) === p;
    if (!path(m.source) || !path(m.target))
      refuse(location, 'expected canonical absolute non-root paths');
    targets.delete(m.target);
    targets.set(
      m.target,
      Object.freeze({ source: m.source, target: m.target, readonly: m.readonly === true }),
    );
  }
  const result = [...targets.values()];
  for (const key of ['source', 'target'] as const) {
    const paths = new Set(result.map((m) => m[key]));
    if (paths.size !== result.length) refuse('mounts', 'overlapping bind sources');
    for (const path of paths)
      for (let parent = posix.dirname(path); parent !== '/'; parent = posix.dirname(parent))
        if (paths.has(parent)) refuse('mounts', 'nested bind paths');
  }
  return Object.freeze(result);
}

/** Locate malformed named commands and individual argv entries before normalization. */
function hookArguments(value: unknown, path: string, named = false): void {
  if (Array.isArray(value)) {
    if (named && !value.length) refuse(path, 'expected a nonempty argv');
    for (const [i, arg] of value.entries()) {
      if (typeof arg !== 'string')
        refuse(path + '[' + String(i) + ']', 'expected a string argument');
      if (i === 0 && !arg) refuse(path + '[0]', 'expected a nonempty executable');
    }
  } else if (!named && value && typeof value === 'object') {
    for (const [name, entry] of Object.entries(value))
      hookArguments(entry, path + '.' + name, true);
  } else if (typeof value !== 'string') refuse(path, 'expected shell text or argv');
}

/** Preserve the settings parser's validation while identifying the offending request. */
function requestedSettings(value: unknown) {
  const path = 'customizations.container-pods';
  const ours = object(value, path);
  literal(ours, path);
  for (const key of Object.keys(ours))
    if (key !== 'settings') refuse(path + '.' + key, 'unknown property');
  if (!('settings' in ours)) return undefined;
  const settings = object(ours.settings, path + '.settings');
  const parsed = parseApplyRequest(settings);
  if (!parsed.ok) {
    for (const [name, entry] of Object.entries(settings)) {
      const single = parseApplyRequest({ [name]: entry });
      if (!single.ok) {
        const field = path + '.settings.' + name;
        if (name === 'extensions') {
          for (const [key, item] of Object.entries(object(entry, field))) {
            const extension = parseApplyRequest({ extensions: { [key]: item } });
            if (!extension.ok) refuse(field + '.' + key, extension.error);
          }
        }
        refuse(field, single.error);
      }
    }
    refuse(path + '.settings', parsed.error);
  }
  return Object.keys(settings).some(
    (k) => k !== 'extensions' || Object.keys(parsed.value.extensions ?? {}).length,
  )
    ? parsed.value
    : undefined;
}

/** Plan a single Docker container from JSONC without contacting an Engine or reading files.
 * After JSONC decoding, unsupported top-level keys are refused in object key
 * enumeration order before active values are validated.
 * Returns the first problem encountered in that order. Success records active
 * and ignored keys, without validating image contents, host grants or build snapshots.
 * @beta
 */
export function parseDockerTemplate(json: string): ParseResult<DockerTemplatePlan> {
  try {
    const input = templateInput(json);
    for (const key of Object.keys(input))
      if (key !== 'customizations' && !ignoredKeys.includes(key) && !active.includes(key))
        refuse(key, refusals.get(key) ?? 'unknown property');
    // Preserve the offending path before shared command normalization can mask it.
    for (const key of active) if (key in input) literal(input[key], key);
    for (const key of templateHooks) if (key in input) hookArguments(input[key], key);
    const hooks = parseHooks(input);
    const honoured: string[] = [],
      ignored: string[] = [];
    let settings: ParsedApplyRequest | undefined;
    for (const [key, value] of Object.entries(input)) {
      if (ignoredKeys.includes(key)) {
        ignored.push(key);
        continue;
      }
      if (key === 'customizations') {
        const tools = object(value, key);
        for (const name of Object.keys(tools))
          if (name !== 'container-pods') ignored.push('customizations.' + name);
        if ('container-pods' in tools) {
          settings = requestedSettings(tools['container-pods']);
          (settings ? honoured : ignored).push(key);
        } else if (!Object.keys(tools).length) ignored.push(key);
        continue;
      }
      const empty =
        templateHooks.some((stage) => stage === key && !(stage in hooks)) ||
        (['containerEnv', 'remoteEnv', 'mounts'].includes(key) &&
          value &&
          typeof value === 'object' &&
          !Object.keys(value).length);
      (empty ? ignored : honoured).push(key);
    }
    if ('overrideCommand' in input && input.overrideCommand !== true)
      refuse('overrideCommand', 'only true guarantees the idle command');
    if ('updateRemoteUserUID' in input && input.updateRemoteUserUID !== false)
      refuse('updateRemoteUserUID', 'only false is supported without a local UID');
    if ('init' in input && typeof input.init !== 'boolean') refuse('init', 'expected a boolean');
    const probe = input.userEnvProbe === undefined ? 'loginInteractiveShell' : input.userEnvProbe;
    if (
      probe !== 'loginInteractiveShell' &&
      probe !== 'loginShell' &&
      probe !== 'interactiveShell' &&
      probe !== 'none'
    )
      refuse('userEnvProbe', 'unknown probe mode');
    const value: DockerTemplatePlan = Object.freeze({
      source: source(input),
      containerEnv: environment(input.containerEnv, 'containerEnv'),
      remoteEnv: environment(input.remoteEnv, 'remoteEnv'),
      ...('containerUser' in input
        ? { containerUser: user(input.containerUser, 'containerUser') }
        : {}),
      ...('remoteUser' in input ? { remoteUser: user(input.remoteUser, 'remoteUser') } : {}),
      userEnvProbe: probe,
      updateRemoteUserUID: false,
      overrideCommand: true,
      init: input.init === true,
      mounts: mounts(input.mounts),
      hooks,
      ...(settings ? { settings } : {}),
      honouredKeys: Object.freeze(honoured),
      ignoredKeys: Object.freeze(ignored),
    });
    plans.add(value);
    return { ok: true, value };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Invalid Docker template' };
  }
}

/** Replace only the source after the authorized build has been inspected. @internal */
export function builtTemplate(plan: DockerTemplatePlan, image: string): DockerTemplatePlan {
  const resolved = Object.freeze({
    ...plan,
    source: Object.freeze({ kind: 'image' as const, image }),
  });
  plans.add(resolved);
  return resolved;
}
