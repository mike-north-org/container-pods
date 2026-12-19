/** Canonical template device definitions and effective environment observations for LXD. */
import type { TemplateMount } from '../template.js';

/** Launch identifies a bind by its position in the parsed mount list. */
export function mountDevice(index: number): string {
  return `template-mount-${String(index)}`;
}

/** Launch identifies a proxy by its unique declared port. */
export function portDevice(port: number): string {
  return `template-port-${String(port)}`;
}

/** The launch bind refers to a node source path and an absolute guest target. */
export function diskDefinition(mount: TemplateMount) {
  return {
    type: 'disk',
    source: mount.source,
    path: mount.target,
    readonly: String(mount.readonly === true),
  };
}

/** The launch proxy connects the same TCP port on node and guest loopback. */
export function proxyDefinition(port: number) {
  const endpoint = `tcp:127.0.0.1:${String(port)}`;
  return { type: 'proxy', listen: endpoint, connect: endpoint };
}

/** Provider dictionaries carry string keys and must be JSON objects. */
export function configRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Decode effective environment keys from an expanded instance configuration. */
export function configuredEnvironment(expanded: unknown): Readonly<Record<string, string>> {
  if (!configRecord(expanded)) throw new Error('Invalid instance configuration');
  const entries: [string, string][] = [];
  for (const [key, value] of Object.entries(expanded)) {
    if (!key.startsWith('environment.')) continue;
    if (typeof value !== 'string') throw new Error('Invalid configured environment');
    entries.push([key.slice('environment.'.length), value]);
  }
  return Object.setPrototypeOf(Object.fromEntries(entries), null) as Record<string, string>;
}
