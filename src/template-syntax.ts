/** Pure devcontainer syntax shared across providers. Capability decisions stay with each parser. */
import { parseTree, type Node, type ParseError } from 'jsonc-parser';
import { parseApplyRequest, type ParsedApplyRequest } from './settings.js';
import type { TemplateCommand } from './template.js';

/** Ordered launch stages whose commands require a launch or an explicit caller step. @internal */
export const templateHooks = [
  'onCreateCommand',
  'updateContentCommand',
  'postCreateCommand',
  'postStartCommand',
  'postAttachCommand',
] as const;

/** Properties whose effects do not apply to this launch and are reported to the caller. */
export const ignoredKeys: readonly string[] = [
  'name',
  'shutdownAction',
  'portsAttributes',
  'otherPortsAttributes',
  'waitFor',
  'secrets',
  '$schema',
];

/** Decode a single JSONC document without losing duplicate declarations. */
export function templateInput(json: string) {
  const errors: ParseError[] = [];
  const tree = parseTree(json, errors, { allowTrailingComma: true });
  if (!tree || errors.length) throw new TypeError('Invalid JSONC');
  return object(decode(tree));
}

/** JSONC objects with duplicate keys cannot express an unambiguous plan. */
function decode(node: Node, context?: string): unknown {
  if (node.type === 'object') {
    const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const property of node.children ?? []) {
      const key = property.children?.[0]?.value as unknown;
      const value = property.children?.[1];
      if (typeof key !== 'string' || !value)
        throw new TypeError(`Invalid ${context ?? 'template'}: invalid key`);
      if (Object.hasOwn(result, key))
        throw new TypeError(`Invalid ${context ?? key}: duplicate key ${key}`);
      result[key] = decode(value, context ?? key);
    }
    return result;
  }
  if (node.type === 'array') return (node.children ?? []).map((child) => decode(child, context));
  return node.value as unknown;
}

/** Require an object where a template property map is expected. */
export function object(value: unknown, key = 'template'): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new TypeError(`Invalid ${key}: expected object`);
  return value as Record<string, unknown>;
}

/** Supported fields must not retain unresolved devcontainer variables. */
export function rejectSubstitutions(value: unknown, key: string): void {
  if (typeof value === 'string' && value.includes('${'))
    throw new TypeError(
      `Unsupported template key: ${key} (substitutions require context not supplied by this library)`,
    );
  if (Array.isArray(value)) for (const entry of value) rejectSubstitutions(entry, key);
  else if (typeof value === 'object' && value !== null)
    for (const [entryKey, entry] of Object.entries(value)) {
      rejectSubstitutions(entryKey, key);
      rejectSubstitutions(entry, key);
    }
}

/** Normalize the standard bind string into the same fields as an object mount. */
export function mountObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'string') return object(value, 'mounts');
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
    else if (char === '"' || closed) throw new TypeError('Invalid mounts: malformed CSV quoting');
    else field += char;
  }
  if (quoted) throw new TypeError('Invalid mounts: unterminated CSV quote');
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
    if (!key || Object.hasOwn(result, key))
      throw new TypeError('Invalid mounts: empty or duplicate field');
    const entry = separator < 0 ? undefined : field.slice(separator + 1);
    if (key === 'readonly') {
      if (entry === undefined || ['1', 't', 'T', 'true', 'TRUE', 'True'].includes(entry))
        result[key] = true;
      else if (['0', 'f', 'F', 'false', 'FALSE', 'False'].includes(entry)) result[key] = false;
      else throw new TypeError('Invalid mounts: readonly must be boolean');
    } else result[key] = key === 'type' ? entry?.toLowerCase() : entry;
  }
  if (result.type !== 'bind') throw new TypeError('Invalid mounts: expected bind type');
  return result;
}

function command(
  value: unknown,
  validateProgram?: (program: string) => void,
  nested = false,
): TemplateCommand {
  if (Array.isArray(value) && typeof value[0] === 'string') validateProgram?.(value[0]);
  if (typeof value === 'string' && (nested || value.length > 0) && !value.includes('\0'))
    return value;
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
      result[key] = command(entry, validateProgram, true) as string | readonly string[];
    if (!Object.keys(result).length) throw new TypeError('Empty command object');
    return Object.freeze(result);
  }
  throw new TypeError('Invalid lifecycle command');
}

/** Keep authored shell, literal argv and parallel groups distinct in lifecycle order. */
export function parseHooks(
  input: Record<string, unknown>,
  validateProgram?: (program: string) => void,
) {
  const output: Partial<Record<(typeof templateHooks)[number], TemplateCommand>> = {};
  for (const key of templateHooks) {
    if (!Object.hasOwn(input, key)) continue;
    const value = input[key];
    if (typeof value === 'string' && value.trim().length === 0) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    if (
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value) &&
      Object.keys(value).length === 0
    )
      continue;
    try {
      output[key] = command(value, validateProgram);
    } catch (error) {
      throw new TypeError(
        `Invalid ${key}: ${error instanceof Error ? error.message : 'invalid command'}`,
        { cause: error },
      );
    }
  }

  return Object.freeze(output);
}

/** Accept unique node loopback ports; another host cannot be reproduced. */
export function parseForwardPorts(value: unknown): readonly number[] {
  if (!Array.isArray(value)) throw new TypeError('Invalid forwardPorts: expected an array');
  const ports = value.map((entry: unknown) => {
    const match =
      typeof entry === 'string' ? /^(?:localhost|127\.0\.0\.1):([0-9]+)$/.exec(entry) : null;
    if (
      typeof entry === 'string' &&
      entry.includes(':') &&
      !/^(?:localhost|127\.0\.0\.1):/.test(entry)
    )
      throw new TypeError('Invalid forwardPorts: forwarding to another host cannot be reproduced');
    const port = typeof entry === 'number' ? entry : match ? Number(match[1]) : NaN;
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw new TypeError('Invalid forwardPorts: expected a localhost TCP port from 1 to 65535');
    return port;
  });
  if (new Set(ports).size !== ports.length)
    throw new TypeError('Invalid forwardPorts: duplicate port');
  return Object.freeze(ports);
}

/** Only the library's own customization can contribute settings. */
export function templateSettings(
  customizations: Record<string, unknown>,
): ParsedApplyRequest | undefined {
  const ours = object(customizations['container-pods'], 'customizations.container-pods');
  rejectSubstitutions(ours, 'customizations');
  if (Object.keys(ours).some((key) => key !== 'settings'))
    throw new TypeError('Invalid customizations.container-pods: unknown property');
  if (Object.hasOwn(ours, 'settings')) {
    const settings = parseApplyRequest(ours.settings);
    if (!settings.ok)
      throw new TypeError(`Invalid customizations.container-pods.settings: ${settings.error}`);
    return settings.value;
  }
  return undefined;
}
