/** LXD command execution and lifecycle safety boundaries. */
import { createAmbientLxdDriver } from './lxd/ambient-driver.js';
import { captureCreationConfig, validateImage } from './lxd/creation-input.js';
import type { Exec, ExecResult, StreamingExec } from './exec.js';
import {
  MutationError,
  failureMessage,
  isCurrentMutationFailure,
  isMutationError,
  markProviderFailure,
  redactFailure,
  mutationFailure,
  recordMutationFailure,
  withMutationContext,
} from './mutation-error.js';
import { posix } from 'node:path';
import { isIP } from 'node:net';
import { validateDeviceName, validateInstanceName, validateNewInstanceName } from './lxd/name.js';

/** Class checks on executor-provided values must not replace the original rejection. */
function isErrorType<T extends Error>(
  value: unknown,
  type: new (...args: never[]) => T,
): value is T {
  try {
    return value instanceof type;
  } catch {
    return false;
  }
}
import { prepareLxd } from './lxd/prepare.js';
import type { ParsedNodeProfile } from './node-profile.js';
import {
  hasPendingOperation,
  LxdOperationObservationError,
  type LxdPendingOperationOptions,
} from './lxd/operations.js';
import { parseSample } from './lxd/samples.js';
import { LxdWrongInstanceTypeError, parseExactInventory, parseInventory } from './lxd/inventory.js';
import {
  LxdVolumeObservationError,
  readRootVolumeIdentity,
  rootVolumePool,
} from './lxd/volume-identity.js';
import { configuredEnvironment, diskDefinition, proxyDefinition } from './lxd/template-config.js';
export { LxdInventoryError, LxdWrongInstanceTypeError } from './lxd/inventory.js';
export { LxdAmbientWrongInstanceTypeError } from './lxd/inventory.js';
export { LxdAmbientInstanceNotFoundError } from './lxd/ambient-driver.js';
import { resolveLxdRemote, type LxdRemote } from './lxd/remote.js';
import { lxdRefusal, requestLxd, waitLxdOperation, writeLxd } from './lxd/http.js';
import { requireConditionalInstanceWrites, UnsupportedLxdVersionError } from './lxd/version.js';
import { verifyLxdIdentity } from './lxd/identity.js';
import { applyCpuWeight } from './lxd/cpu-weight.js';
import { isLocalCgroupHost } from './lxd/cgroup-locality.js';
import { registerGuestUpdateDriver } from './lxd/guest-update-driver.js';
import {
  PodReplacedError,
  StartRefusedError,
  type PodIdentityOptions,
  type PodStartIdentity,
  type PodInfo,
  type PodSample,
} from './pod-driver.js';
import {
  isApplyResultForRequest,
  parseApplyResult,
  type ParsedApplyRequest,
  type ParsedApplyResult,
  type SettingResult,
} from './settings.js';
export { StartRefusedError } from './pod-driver.js';

/** An instance changed after it was read, so the conditional write was refused. */
export class LxdConflictError extends Error {
  constructor() {
    super('LXD instance changed since it was read');
    this.name = 'LxdConflictError';
  }
}

/** Removal failed after this call successfully stopped the instance. */
export class LxdForceRemovePartialError extends Error {
  constructor(
    readonly instanceName: string,
    cause: unknown,
  ) {
    super(`LXD removal failed after stopping ${instanceName}`, { cause });
    this.name = 'LxdForceRemovePartialError';
  }
}

/** Configuration and cancellation scoped to the initial instance creation. */
export interface LxdCreateOptions {
  /** Nonempty values in LXD's user. namespace, stored verbatim at creation; keys and values must not contain NUL. */
  readonly config?: Readonly<Record<string, string>>;
  /** Cancels the client command; cancellation after dispatch leaves its outcome unknown. */
  readonly signal?: AbortSignal;
}

/** A dispatched create may have succeeded despite the missing successful reply. */
export class LxdCreateIndeterminateError extends MutationError {
  constructor(
    readonly operation: 'create' | 'launch',
    readonly instanceName: string,
    readonly project: string,
    cause?: unknown,
  ) {
    super(
      'indeterminate',
      `LXD ${operation} outcome is indeterminate for ${instanceName} in project ${project}${cause === undefined ? '' : `: ${failureMessage(cause)}`}`,
      { cause },
    );
    this.name = 'LxdCreateIndeterminateError';
  }
}

/** Encode the configuration for the CLI's YAML stdin without changing its values. */
function creationInput(config: Record<string, string> | undefined): string | undefined {
  if (config === undefined) return undefined;
  // YAML folds some Unicode separators and rejects other literal code points.
  return JSON.stringify({ config }).replace(
    /[\u007f-\u009f\u2028\u2029\ufffe\uffff]/gu,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/** A successful exact inventory observation found no instance. */
export class LxdInstanceNotFoundError extends Error {
  constructor(
    readonly instanceName: string,
    readonly project: string,
  ) {
    super(`LXD instance ${instanceName} not found`);
    this.name = 'LxdInstanceNotFoundError';
  }
}

/** The selected daemon does not contain the requested image. */
export class LxdImageNotFoundError extends Error {
  constructor(readonly image: string) {
    super(`LXD image ${image} not found`);
    this.name = 'LxdImageNotFoundError';
  }
}

// Staging beside the destination makes replacement atomic on the same filesystem.
const exportScript = `set -eu
umask 077
stage=$(mktemp -d -- "$4/.container-pods-export.XXXXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
LXC_ALIASES=1 lxc --project "$3" export --instance-only -- "$1" "$stage/archive"
mv -fT -- "$stage/archive" "$2"`;

/**
 * Interpret LXD's host-side instance memory total without treating fallback as proof.
 * LXD 5.21 and current read the cgroup, but substitute system memory when the
 * limit is unavailable or exceeds system memory:
 * https://github.com/canonical/lxd/blob/lxd-5.21.11/lxd/cgroup/abstraction.go#L86-L132
 * https://github.com/canonical/lxd/blob/main/lxd/cgroup/abstraction.go#L86-L132
 * The state field is memory.total and the node field is resources.memory.total:
 * https://github.com/canonical/lxd/blob/lxd-5.21.11/lxd/instance/drivers/driver_lxc.go#L7078-L7112
 * https://github.com/canonical/lxd/blob/main/lxd/instance/drivers/driver_lxc.go#L6047-L6081
 * https://github.com/canonical/lxd/blob/main/shared/api/resource.go
 * The resources total can replace MemTotal with physical memory, so equality
 * with the post-write state alone cannot exclude LXD's fallback:
 * https://github.com/canonical/lxd/blob/lxd-5.21.11/lxd/resources/memory.go#L199-L223
 * https://github.com/canonical/lxd/blob/main/lxd/resources/memory.go
 * The instance MemTotal metric also uses the effective cgroup limit, not a
 * separate node MemTotal:
 * https://github.com/canonical/lxd/blob/lxd-5.21.11/lxd/instance/drivers/driver_lxc.go#L7987-L7989
 * https://github.com/canonical/lxd/blob/main/lxd/instance/drivers/driver_lxc.go#L6936-L6939
 * Require a changed observation below the resources total; an already applied
 * value is ambiguous. If system memory changes between reads, fallback values
 * can change too, so callers must avoid concurrent host memory reconfiguration.
 * A successful first cgroup read followed by an unsuccessful one can also
 * resemble a change to the fallback value; the API does not expose that failure.
 * This observes the instance's own limit; ancestors may impose a lower ceiling.
 * A clear is ambiguous because an unlimited cgroup and an unreadable one have
 * the same state response.
 */
function memoryOutcome(
  value: unknown,
  hostTotal: unknown,
  requested: number | undefined,
  before?: unknown,
): SettingResult {
  if (
    requested !== undefined &&
    typeof value === 'number' &&
    value > 0 &&
    value === requested &&
    typeof before === 'number' &&
    before > 0 &&
    before !== value &&
    typeof hostTotal === 'number' &&
    value < hostTotal
  )
    return { status: 'enforced' };
  return {
    status: 'configured-only',
    reason:
      requested === undefined
        ? 'LXD state cannot distinguish an unlimited cgroup from an unreadable one'
        : `Observed memory total: ${String(value)}, before: ${String(before)}; unchanged, unavailable, or at or above node memory is ambiguous`,
  };
}

/** Image references must remain a single positional operand. */
/** An HTTP rejection confirms the instance update was not accepted. */

/** Dependencies required to run LXD commands. */
export interface ScopedLxdDriverOptions {
  /** Runs commands on the node containing the instances. */
  readonly exec: Exec;
  /**
   * Optional transport for byte output with backpressure. Both transports must
   * preserve scoped requests and use the same node, default remote and LXD
   * client configuration, so observations and writes address the same daemon.
   */
  readonly streamingExec?: StreamingExec;
  /** LXD project on the explicit remote, or the client's default remote when omitted. */
  readonly project: string;
  /** Explicit client alias and authenticated HTTP endpoint on the exec node. */
  readonly connection?: {
    readonly kind?: never;
    readonly remote: string;
    readonly endpoint:
      | { readonly kind: 'unix'; readonly socketPath: string }
      | {
          readonly kind: 'https';
          readonly url: string;
          readonly clientCertPath: string;
          readonly clientKeyPath: string;
          readonly serverCertPath: string;
        };
  };
  /** Authorizes starting by name before any lifecycle observation. */
  readonly canStart: (name: string) => boolean | Promise<boolean>;
  /** Opt-in identity-aware fence; may read pod state before it runs. */
  readonly canStartIdentity?: (pod: PodStartIdentity) => boolean | Promise<boolean>;
}

/** Options selecting the destination from the client's configuration per call. */
export type AmbientLxdDriverOptions = Pick<
  ScopedLxdDriverOptions,
  'exec' | 'streamingExec' | 'canStart'
> & {
  readonly connection: import('./lxd/ambient-connection.js').AmbientLxdConnection;
  readonly project?: never;
  readonly canStartIdentity?: never;
};

/** Dependencies and mutually exclusive destination selection for the LXD driver. */
export type LxdDriverOptions = ScopedLxdDriverOptions | AmbientLxdDriverOptions;

/**
 * Construct an LXD driver using the caller's node executor and start fence.
 * Ambient CLI selection delegates the destination to each invocation of the trusted client.
 * In scoped modes, replacement can occur between the final identity observation and the LXD request, so callers must serialize lifecycle operations.
 * Each request uses the daemon resolved by the caller's client configuration; identity guarantees assume it remains stable while operations are pending.
 * Explicit denial of root volume visibility omits the identity; an identity-conditional operation then refuses.
 */
export function createLxdDriver(options: LxdDriverOptions): LxdDriver {
  if (options.connection?.kind === 'ambient-cli') {
    if (
      options.project !== undefined ||
      'canStartIdentity' in options ||
      'remote' in options.connection ||
      'endpoint' in options.connection
    ) {
      throw new TypeError(
        'Ambient LXD options cannot include project, endpoint, remote, or identity overrides',
      );
    }
    return createAmbientLxdDriver(options);
  }
  return createScopedLxdDriver(options as ScopedLxdDriverOptions);
}

/** Construct the project-scoped driver with its existing validation and safety checks. */
function createScopedLxdDriver(options: ScopedLxdDriverOptions) {
  const project = options.project;
  // Retain the selected alias even if the caller later mutates its options.
  const connection = options.connection && { ...options.connection };
  if (connection && (!connection.remote || /[=:\0]/.test(connection.remote)))
    throw new TypeError('Invalid LXD remote name');
  const endpoint = connection?.endpoint;
  let explicitRemote: LxdRemote | undefined;
  if (endpoint) {
    if (endpoint.kind === 'unix') {
      if (!endpoint.socketPath.startsWith('/') || endpoint.socketPath.includes('\0'))
        throw new TypeError('Invalid LXD socket');
      explicitRemote = { baseUrl: 'http://lxd', curlArgs: ['--unix-socket', endpoint.socketPath] };
    } else {
      const url = new URL(endpoint.url);
      if (
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        url.pathname !== '/' ||
        url.search ||
        url.hash ||
        [endpoint.clientCertPath, endpoint.clientKeyPath, endpoint.serverCertPath].some(
          (p) => !p.startsWith('/') || p.includes('\0'),
        )
      )
        throw new TypeError('Invalid LXD HTTPS endpoint');
      explicitRemote = {
        baseUrl: url.origin,
        curlArgs: [
          '--cert',
          endpoint.clientCertPath,
          '--key',
          endpoint.clientKeyPath,
          '--cacert',
          endpoint.serverCertPath,
        ],
      };
    }
  }
  /** Bind all supported client operands to the caller-selected alias. */
  function pinArgs(input: readonly string[]): readonly string[] {
    if (!connection) return input;
    const args = [...input];
    const prefix = `${connection.remote}:`;
    const pin = (index: number) => {
      const value = args[index];
      if (value === undefined) throw new Error('Missing LXD operand');
      if (!value.startsWith(prefix)) args[index] = prefix + value;
    };
    const op = args[0];
    if (op === 'query') pin(args[1] === '--' ? 2 : 1);
    else if (op === 'list') {
      const separator = args.indexOf('--');
      if (separator < 0) args.push('--', prefix);
      else if (args[separator + 1]?.endsWith(':')) {
        if (args[separator + 1] !== prefix) throw new Error('Conflicting LXD remote');
      } else args.splice(separator + 1, 0, prefix);
    } else if (op === 'operation') args.push('--', prefix);
    else if (op === 'import') {
      // Import selects its daemon from a standalone remote before the archive.
      args.splice(4, 0, prefix);
    } else if (op === 'init' || op === 'launch') {
      // An unqualified image otherwise resolves on the client's default remote.
      const imageIndex = args.length - 2;
      if (!args[imageIndex]?.includes(':')) pin(imageIndex);
      pin(args.length - 1);
    } else if (op === 'config') {
      const separator = args.indexOf('--');
      const operand = separator >= 0 ? separator + 1 : args[1] === 'device' ? 3 : 2;
      pin(operand);
      if (separator < 0) args.splice(operand, 0, '--');
    } else if (op === 'exec') {
      // String flag values can themselves be the operand separator.
      let index = 1;
      while (index < args.length && args[index] !== '--') {
        index += args[index] === '--cwd' || args[index] === '--env' ? 2 : 1;
      }
      pin(index + 1);
    } else if (['start', 'restart', 'pause'].includes(op ?? '')) pin(args.indexOf('--') + 1);
    else throw new Error('Unsupported explicitly scoped LXD command');
    return args;
  }
  // LXD validates project names as ASCII entity names and excludes separators.
  // https://github.com/canonical/lxd/blob/main/lxd/project/project.go#L19-L58
  if (
    typeof project !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(project) ||
    project === '.' ||
    project === '..'
  )
    throw new TypeError('Invalid LXD project');
  // LXD uses this re-exec guard to suppress alias expansion. `env` preserves
  // the node's existing remote, certificate, and environment configuration.
  const scopeRequest = (request: Parameters<Exec>[0]): Parameters<Exec>[0] =>
    request.command === 'lxc'
      ? {
          ...request,
          command: 'env',
          args: [
            'LXC_ALIASES=1',
            'lxc',
            ...(request.args?.[0] === 'query' ? [] : ['--project', project]),
            ...(request.args?.[0] === 'query' && request.args[1] !== '--'
              ? (() => {
                  const args = pinArgs(request.args);
                  return ['query', ...args.slice(2), '--', args[1] ?? ''];
                })()
              : pinArgs(request.args ?? [])),
          ],
        }
      : request;
  const run: Exec = async (request) => {
    try {
      return await options.exec(scopeRequest(request));
    } catch (error) {
      if (isMutationError(error)) throw mutationFailure('not-applied', error);
      throw error;
    }
  };
  async function command(args: readonly string[]): Promise<void> {
    if (args[0] === 'query' && args.includes('--wait')) {
      const path = args[1];
      const method = args[args.indexOf('--request') + 1];
      const dataIndex = args.indexOf('--data');
      if (!path || !['PUT', 'POST', 'PATCH', 'DELETE'].includes(method ?? ''))
        throw mutationFailure('not-applied', new Error('Invalid LXD mutation request'));
      let remote: LxdRemote;
      try {
        remote = await resolveLxdRemote(options.exec);
        await verifyLxdIdentity(options.exec, remote, project);
      } catch (error) {
        throw mutationFailure('not-applied', error);
      }
      const scoped = path.includes('?') ? path : `${path}?project=${encodeURIComponent(project)}`;
      await writeLxd(
        options.exec,
        remote,
        project,
        scoped,
        method as 'PUT' | 'POST' | 'PATCH' | 'DELETE',
        dataIndex < 0 ? undefined : args[dataIndex + 1],
      );
      return;
    }
    let result: ExecResult;
    try {
      result = await options.exec(scopeRequest({ command: 'lxc', args }));
    } catch (error) {
      throw mutationFailure('indeterminate', error);
    }
    if (result.signal !== null)
      throw mutationFailure('indeterminate', new Error(`lxc interrupted: ${result.stderr}`));
    if (result.exitCode !== 0)
      throw mutationFailure('indeterminate', new Error(`lxc failed: ${result.stderr}`));
  }
  /** Capture the admission policy once so a pending call cannot change policies. */
  function selectFence() {
    const identity = options.canStartIdentity;
    return identity ? { identity } : { legacy: options.canStart };
  }
  async function fence(name: string, instanceId?: string, selected = selectFence()): Promise<void> {
    validateInstanceName(name);
    const pod = { name, ...(instanceId === undefined ? {} : { instanceId }) };
    let permitted: boolean;
    try {
      permitted = await (selected.identity
        ? selected.identity.call(options, pod)
        : selected.legacy.call(options, name));
    } catch (error) {
      throw mutationFailure('not-applied', error);
    }
    if (!permitted) throw new StartRefusedError(name);
  }
  /** A failed client call cannot establish whether the daemon committed creation. */
  async function createInstance(
    operation: 'create' | 'launch',
    image: string,
    name: string,
    config: Record<string, string> | undefined,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    signal?.throwIfAborted();
    if (explicitRemote && !image.includes(':')) {
      // Read and create on the verified endpoint so no CLI alias lookup can change the source.
      const { supportsCreateStart } = await verifyLxdIdentity(
        options.exec,
        explicitRemote,
        project,
        connection?.remote,
      );
      signal?.throwIfAborted();
      const suffix = `?project=${encodeURIComponent(project)}`;
      const alias = await requestLxd(
        options.exec,
        explicitRemote,
        `/1.0/images/aliases/${encodeURIComponent(image)}${suffix}`,
        undefined,
        signal,
      );
      let fingerprint: unknown;
      if (alias.status === 200) {
        const body: unknown = JSON.parse(alias.body);
        if (
          typeof body === 'object' &&
          body !== null &&
          'metadata' in body &&
          typeof body.metadata === 'object' &&
          body.metadata !== null &&
          'target' in body.metadata
        )
          fingerprint = body.metadata.target;
      } else if (alias.status === 404) {
        // LXD rejects invalid fingerprint prefixes before looking for a matching image.
        // https://github.com/canonical/lxd/blob/lxd-5.21.11/lxd/images.go#L127-L142
        if (!/^[a-f0-9]{12,64}$/.test(image)) throw new LxdImageNotFoundError(image);
        const result = await requestLxd(
          options.exec,
          explicitRemote,
          `/1.0/images/${encodeURIComponent(image)}${suffix}`,
          undefined,
          signal,
        );
        if (result.status === 404) throw new LxdImageNotFoundError(image);
        if (result.status !== 200) throw new Error(`LXD image read HTTP ${String(result.status)}`);
        const body: unknown = JSON.parse(result.body);
        if (
          typeof body === 'object' &&
          body !== null &&
          'metadata' in body &&
          typeof body.metadata === 'object' &&
          body.metadata !== null &&
          'fingerprint' in body.metadata
        )
          fingerprint = body.metadata.fingerprint;
      } else throw new Error(`LXD alias read HTTP ${String(alias.status)}`);
      if (typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(fingerprint))
        throw new Error('Invalid LXD image fingerprint');
      signal?.throwIfAborted();
      // LXD 5.21 supports starting the newly created instance inside the create operation.
      // https://canonical.com/lxd/docs/v5.21/api-extensions/#instance-create-start
      const start = operation === 'launch';
      if (start && !supportsCreateStart)
        throw new UnsupportedLxdVersionError('Unsupported LXD server version');
      try {
        const result = await requestLxd(
          options.exec,
          explicitRemote,
          `/1.0/instances${suffix}`,
          {
            method: 'POST',
            body: JSON.stringify({
              name,
              config,
              ...(start ? { start } : {}),
              source: { type: 'image', fingerprint },
            }),
          },
          signal,
        );
        if (result.status < 200 || result.status >= 300)
          throw new Error(`LXD instance write HTTP ${String(result.status)}`);
        await waitLxdOperation(options.exec, explicitRemote, project, result.body, signal);
      } catch {
        throw new LxdCreateIndeterminateError(operation, name, project);
      }
      return;
    }
    const input = creationInput(config);
    /** Only sanitized diagnostics may escape when creation carries private configuration. */
    const diagnostic = (cause: unknown): unknown => {
      if (input === undefined) return cause;
      const parsed = JSON.parse(input) as { config: Record<string, string> };
      let message = failureMessage(cause);
      for (const value of Object.values(parsed.config)) {
        message = message.replaceAll(value, '[redacted]');
        const encoded = JSON.stringify(value).slice(1, -1);
        if (encoded !== value) message = message.replaceAll(encoded, '[redacted]');
      }
      return new Error(message);
    };
    let result: ExecResult;
    try {
      result = await options.exec(
        scopeRequest({
          command: 'lxc',
          args: [operation === 'create' ? 'init' : 'launch', '--', image, name],
          ...(input === undefined ? {} : { stdin: input }),
          ...(signal === undefined ? {} : { signal }),
        }),
      );
    } catch (cause) {
      throw recordMutationFailure(
        new LxdCreateIndeterminateError(operation, name, project, diagnostic(cause)),
      );
    }
    if (result.signal !== null)
      throw recordMutationFailure(
        new LxdCreateIndeterminateError(
          operation,
          name,
          project,
          diagnostic(new Error(result.stderr)),
        ),
      );
    if (result.exitCode !== 0) {
      const cause = diagnostic(new Error(`lxc failed: ${result.stderr}`));
      throw recordMutationFailure(new LxdCreateIndeterminateError(operation, name, project, cause));
    }
  }
  function instancePath(name: string, state = false): string {
    return `/1.0/instances/${encodeURIComponent(name)}${state ? '/state' : ''}?project=${encodeURIComponent(project)}`;
  }
  /** Read a project-scoped API representation through the operation's resolved connection. */
  async function queryRemote(remote: LxdRemote, path: string): Promise<unknown> {
    const response = await requestLxd(options.exec, remote, path);
    if (response.status !== 200) throw new Error(`LXD read HTTP ${String(response.status)}`);
    const envelope: unknown = JSON.parse(response.body);
    if (typeof envelope !== 'object' || envelope === null || !('metadata' in envelope))
      throw new Error('Invalid LXD response');
    return envelope.metadata;
  }
  /**
   * Write an instance's settings together against the version used to decide them.
   * LXD's ETag excludes description, so a concurrent description-only edit can be lost.
   * LXD holds its instance operation lock across the ETag check and update:
   * https://github.com/canonical/lxd/blob/lxd-5.21.11/lxd/instance_patch.go
   * https://github.com/canonical/lxd/blob/main/lxd/instance_patch.go
   */
  async function patchInstanceConfig(
    remote: LxdRemote,
    name: string,
    etag: string,
    config: Readonly<Record<string, string>>,
    description: string,
  ): Promise<'written' | 'conflict'> {
    // A conditional update requires a strong validator before the transport is called.
    if (!/^"[\x21\x23-\x7e\x80-\xff]*"$/.test(etag))
      throw mutationFailure('not-applied', new Error('Invalid ETag'));
    let response;
    try {
      response = await requestLxd(options.exec, remote, instancePath(name), {
        etag,
        body: JSON.stringify({ config, description }),
      });
    } catch (error) {
      throw mutationFailure('indeterminate', error);
    }
    const refusal = lxdRefusal(response);
    if (response.status === 412 && refusal !== undefined) return 'conflict';
    if (response.status < 200 || response.status >= 300)
      throw mutationFailure(
        refusal === undefined ? 'indeterminate' : 'failed',
        new Error(`LXD write HTTP ${String(response.status)}: ${response.body}`),
      );
    try {
      await waitLxdOperation(options.exec, remote, project, response.body);
    } catch (error) {
      throw mutationFailure('indeterminate', error);
    }
    return 'written';
  }
  /** Read identity and provider fields together, optionally on a pinned remote. */
  async function readInstanceRow(name: string, signal?: AbortSignal, remote?: string) {
    const result = await run({
      command: 'lxc',
      args: [
        'list',
        '--format',
        'json',
        '--',
        ...(remote ? [`${remote}:`] : []),
        `^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`,
      ],
      ...(signal === undefined ? {} : { signal }),
    });
    if (result.exitCode !== 0 || result.signal !== null)
      throw new Error(`lxc failed: ${result.stderr}`);
    return parseExactInventory(result.stdout, name, project);
  }
  /** Bind the middle instance row to the same root-volume identity on both sides. */
  async function readExactInstance(name: string, signal?: AbortSignal, remote?: string) {
    const entry = await readInstanceRow(name, signal, remote);
    if (!entry) return undefined;
    try {
      const before = await readRootVolumeIdentity(run, entry.fields, name, project, remote, signal);
      const current = await readInstanceRow(name, signal, remote);
      if (!current) return undefined;
      if (rootVolumePool(entry.fields) !== rootVolumePool(current.fields)) return current;
      const after = await readRootVolumeIdentity(
        run,
        current.fields,
        name,
        project,
        remote,
        signal,
      );
      return {
        ...current,
        pod: {
          ...current.pod,
          ...(before !== undefined && before === after ? { instanceId: after } : {}),
        },
      };
    } catch (error) {
      if (!isErrorType(error, LxdVolumeObservationError)) throw error;
      if (error.reason === 'denied') return entry;
      return readInstanceRow(name, signal, remote);
    }
  }
  async function getInstance(name: string, signal?: AbortSignal): Promise<PodInfo | undefined> {
    return (await readExactInstance(name, signal))?.pod;
  }

  /** Compare the selected incarnation before a lifecycle request. */
  async function checkIdentity(name: string, options?: PodIdentityOptions): Promise<void> {
    validateInstanceName(name);
    let expected: string | undefined;
    try {
      expected = options?.expectedInstanceId;
    } catch (error) {
      throw mutationFailure('not-applied', error);
    }
    if (expected === undefined) return;
    let instance: PodInfo | undefined;
    try {
      instance = await getInstance(name);
    } catch (error) {
      if (isErrorType(error, LxdWrongInstanceTypeError))
        throw new PodReplacedError(expected, undefined);
      throw error;
    }
    if (!instance) throw new LxdInstanceNotFoundError(name, project);
    if (instance.instanceId !== expected) throw new PodReplacedError(expected, instance.instanceId);
  }

  /** Build identical byte-oriented exec requests for both transports. */
  function guestExecRequest(
    target: string,
    argv: readonly string[],
    settings: Pick<Parameters<Exec>[0], 'stdin' | 'signal'> & {
      env?: Readonly<Record<string, string>>;
      cwd?: string;
      forceNoninteractive?: boolean;
    },
  ): Parameters<Exec>[0] {
    if (argv.length === 0) throw new TypeError('Guest command is empty');
    return {
      command: 'lxc',
      args: [
        'exec',
        ...(settings.forceNoninteractive === false ? [] : ['--force-noninteractive']),
        ...(settings.cwd === undefined ? [] : ['--cwd', settings.cwd]),
        ...Object.entries(settings.env ?? {}).flatMap(([key, value]) => [
          '--env',
          `${key}=${value}`,
        ]),
        '--',
        target,
        ...argv,
      ],
      ...(settings.stdin === undefined ? {} : { stdin: settings.stdin }),
      ...(settings.signal === undefined ? {} : { signal: settings.signal }),
    };
  }

  /** Stream a request with the same project and alias guard used by buffered exec. */
  function streamGuest(request: Parameters<Exec>[0], sink: Parameters<StreamingExec>[1]) {
    if (!options.streamingExec || typeof sink !== 'function') {
      throw new TypeError('Streaming transport and sink are required');
    }
    return options.streamingExec(scopeRequest(request), sink);
  }
  /** Both create capabilities share the stopped-create path regardless of receiver. */
  async function createStopped(
    image: string,
    name: string,
    options?: LxdCreateOptions,
  ): Promise<void> {
    validateNewInstanceName(name);
    validateImage(image);
    const config = captureCreationConfig(options);
    await createInstance('create', image, name, config, options?.signal);
  }
  const settingsOperations = {
    /**
     * Apply settings conditionally and report observed enforcement. Conflicts
     * are reported and never retried. The guarantee covers instance and profile
     * API changes fenced by the instance ETag. Profile data is included at
     * check time, but profiles may change before the update reloads them.
     * LXD internal writers can bypass the update lock: for example, a DevLXD
     * update to volatile.last_state.ready can be reverted by this write. That
     * race is outside the guarantee. The ETag also excludes description.
     * For CPU weight, container root can race init between cgroups during the
     * membership reads; the target is constrained to an ancestor or self with
     * the payload name, and the value written is the requested weight.
     * https://github.com/canonical/lxd/issues/18833
     * https://github.com/canonical/lxd/blob/lxd-5.21.11/lxd/devlxd.go#L114-L142
     * https://github.com/canonical/lxd/blob/lxd-5.21.11/lxd/instance_patch.go#L81-L108
     * https://github.com/canonical/lxd/blob/lxd-5.21.11/lxd/instance/drivers/driver_common.go#L333-L367
     * @throws LxdAmbientUnsupportedError Always in ambient CLI mode.
     */
    async apply(
      name: string,
      request: ParsedApplyRequest,
      remoteName?: string,
    ): Promise<ParsedApplyResult> {
      validateInstanceName(name);
      const empty = parseApplyResult({});
      if (!empty.ok) throw new Error(empty.error);
      // The coverage helper validates parser ownership before inspecting the request.
      isApplyResultForRequest(empty.value, request);
      const result: {
        memoryMax?: SettingResult;
        cpuWeight?: SettingResult;
        nice?: SettingResult;
        extensions?: Record<string, SettingResult>;
      } = {};
      let remoteRead: Promise<LxdRemote> | undefined;
      const getRemote = (): Promise<LxdRemote> =>
        (remoteRead ??= (async () => {
          const remote = explicitRemote ?? (await resolveLxdRemote(options.exec, remoteName));
          await verifyLxdIdentity(options.exec, remote, project, connection?.remote ?? remoteName);
          return remote;
        })());
      const queryPinned = async (path: string): Promise<unknown> => {
        const response = await requestLxd(options.exec, await getRemote(), path);
        if (response.status !== 200) throw new Error(`LXD query HTTP ${String(response.status)}`);
        const envelope: unknown = JSON.parse(response.body);
        if (typeof envelope !== 'object' || envelope === null || !('metadata' in envelope))
          throw new Error('Invalid LXD response');
        return envelope.metadata;
      };
      let instanceRead: Promise<{ instance: unknown; etag: string }> | undefined;
      const readInstance = (): Promise<{ instance: unknown; etag: string }> =>
        (instanceRead ??= (async () => {
          const response = await requestLxd(options.exec, await getRemote(), instancePath(name));
          if (response.status !== 200 || !response.etag)
            throw new Error('Instance read lacks ETag');
          const envelope: unknown = JSON.parse(response.body);
          if (typeof envelope !== 'object' || envelope === null || !('metadata' in envelope))
            throw new Error('Invalid instance response');
          const instance = envelope.metadata;
          if (
            typeof instance !== 'object' ||
            instance === null ||
            !('description' in instance) ||
            typeof instance.description !== 'string'
          )
            throw new Error('Invalid instance description');
          const location =
            'location' in instance && typeof instance.location === 'string'
              ? instance.location
              : undefined;
          await requireConditionalInstanceWrites(
            options.exec,
            await getRemote(),
            project,
            location,
          );
          return { instance: envelope.metadata, etag: response.etag };
        })());
      const patchCpu = async (etag: string, config: Record<string, string>) => {
        const snapshot = await readInstance();
        const instance = snapshot.instance as { description: string };
        return patchInstanceConfig(await getRemote(), name, etag, config, instance.description);
      };
      type CpuWrite = {
        etag: string;
        config: Record<string, string>;
        resolve: (value: 'written' | 'conflict') => void;
        reject: (error: unknown) => void;
      };
      let pendingCpu: CpuWrite | undefined;
      let signalCpuReady: () => void = () => {};
      const cpuReady = new Promise<void>((resolve) => {
        signalCpuReady = resolve;
      });
      const batchCpu = request.memoryMax !== undefined && request.memoryMax.action !== 'leave';
      let cpuPromise: Promise<SettingResult> | undefined;
      if (request.cpuWeight && request.cpuWeight.action !== 'leave') {
        cpuPromise = applyCpuWeight(
          (request) => options.exec(scopeRequest(request)),
          project,
          name,
          request.cpuWeight,
          readInstance,
          async (etag, config) => {
            if (!batchCpu) return patchCpu(etag, config);
            return new Promise<'written' | 'conflict'>((resolve, reject) => {
              pendingCpu = { etag, config, resolve, reject };
              signalCpuReady();
            });
          },
          async () => {
            try {
              const remote = await getRemote();
              const snapshot = await readInstance();
              const data = await queryPinned(`/1.0?project=${encodeURIComponent(project)}`);
              if (
                typeof data !== 'object' ||
                data === null ||
                !('environment' in data) ||
                typeof data.environment !== 'object' ||
                data.environment === null
              )
                return undefined;
              const env = data.environment as Record<string, unknown>;
              const instance = snapshot.instance;
              const location =
                typeof instance === 'object' &&
                instance !== null &&
                'location' in instance &&
                typeof instance.location === 'string'
                  ? instance.location
                  : undefined;
              const socketIndex = remote.curlArgs.indexOf('--unix-socket');
              const socket = socketIndex < 0 ? undefined : remote.curlArgs[socketIndex + 1];
              const local = isLocalCgroupHost(
                Boolean(socket),
                env['server_clustered'],
                typeof env['server_name'] === 'string' ? env['server_name'] : undefined,
                location,
              );
              return local && socket ? { socket, baseUrl: remote.baseUrl } : undefined;
            } catch {
              return undefined;
            }
          },
          queryPinned,
        ).finally(signalCpuReady);
        // Observe early rejection while the memory preflight is still running.
        void cpuPromise.catch(() => undefined);
      } else signalCpuReady();
      if (request.nice && request.nice.action !== 'leave')
        result.nice = {
          status: 'unsupported',
          reason: 'Nice is a per-process attribute, not an instance setting',
        };
      for (const [key, value] of Object.entries(request.extensions ?? {})) {
        if (value && value.action !== 'leave') {
          result.extensions ??= Object.create(null) as Record<string, SettingResult>;
          result.extensions[key] = {
            status: 'unsupported',
            reason: 'LXD driver defines no extensions',
          };
        }
      }
      const memory = request.memoryMax;
      if (memory && memory.action !== 'leave') {
        let preflightFailure: unknown;
        let preflightFailed = false;
        const expected = memory.action === 'clear' ? 'max' : String(memory.value);
        let location: string | undefined;
        let target = '';
        let before: unknown;
        let remote: LxdRemote | undefined;
        let etag = '';
        let description: string | undefined;
        try {
          remote = await getRemote();
          const snapshot = await readInstance();
          etag = snapshot.etag;
          const instance: unknown = snapshot.instance;
          if (
            typeof instance !== 'object' ||
            instance === null ||
            !('type' in instance) ||
            !('expanded_config' in instance) ||
            typeof instance.expanded_config !== 'object' ||
            instance.expanded_config === null
          )
            throw new Error('Invalid instance configuration');
          if (!('description' in instance) || typeof instance.description !== 'string')
            throw new Error('Invalid instance description');
          description = instance.description;
          location =
            'location' in instance && typeof instance.location === 'string'
              ? instance.location
              : undefined;
          if (instance.type !== 'container')
            result.memoryMax = {
              status: 'unsupported',
              reason: 'Memory limits are supported only for containers',
            };
          else if (
            'limits.memory.enforce' in instance.expanded_config &&
            instance.expanded_config['limits.memory.enforce'] === 'soft'
          )
            result.memoryMax = {
              status: 'unsupported',
              reason: 'Soft memory enforcement does not provide a hard limit',
            };
          if (!result.memoryMax && memory.action === 'clear') {
            if (
              !('profiles' in instance) ||
              !Array.isArray(instance.profiles) ||
              !instance.profiles.every((profile: unknown) => typeof profile === 'string')
            )
              throw new Error('Invalid instance profiles');
            for (const profile of instance.profiles) {
              const path = `/1.0/profiles/${encodeURIComponent(profile)}?project=${encodeURIComponent(project)}`;
              const data = await queryRemote(remote, path);
              if (
                typeof data !== 'object' ||
                data === null ||
                !('config' in data) ||
                typeof data.config !== 'object' ||
                data.config === null
              )
                throw new Error('Invalid profile configuration');
              if ('limits.memory' in data.config && data.config['limits.memory']) {
                result.memoryMax = {
                  status: 'unsupported',
                  reason: 'An attached profile supplies a memory limit',
                };
                break;
              }
            }
          }
        } catch (error) {
          if (!(error instanceof UnsupportedLxdVersionError)) {
            preflightFailure = error;
            preflightFailed = true;
          }
          result.memoryMax =
            error instanceof UnsupportedLxdVersionError
              ? { status: 'unsupported', reason: error.message }
              : { status: 'failed', error: `Cannot inspect instance: ${String(error)}` };
        }
        if (!result.memoryMax) {
          try {
            if (!remote) throw new Error('Remote unavailable');
            const data = await queryRemote(remote, `/1.0?project=${encodeURIComponent(project)}`);
            const environment =
              typeof data === 'object' && data !== null && 'environment' in data
                ? data.environment
                : undefined;
            if (
              typeof environment !== 'object' ||
              environment === null ||
              !('server_clustered' in environment) ||
              typeof environment.server_clustered !== 'boolean'
            )
              throw new Error('Invalid cluster state');
            if (environment.server_clustered) {
              if (!location) throw new Error('Cluster instance location unavailable');
              target = `&target=${encodeURIComponent(location)}`;
            }
            const memberData = target
              ? await queryRemote(remote, `/1.0?project=${encodeURIComponent(project)}${target}`)
              : data;
            const memberEnvironment =
              typeof memberData === 'object' && memberData !== null && 'environment' in memberData
                ? memberData.environment
                : undefined;
            const architecture =
              typeof memberEnvironment === 'object' &&
              memberEnvironment !== null &&
              'kernel_architecture' in memberEnvironment
                ? memberEnvironment.kernel_architecture
                : undefined;
            const alignment = architecture === 'x86_64' || architecture === 's390x' ? 4096 : 65536;
            if (memory.action === 'set' && memory.value % alignment !== 0)
              result.memoryMax = {
                status: 'unsupported',
                reason: `Memory must be aligned to ${String(alignment)} bytes`,
              };
          } catch (error) {
            preflightFailure = error;
            preflightFailed = true;
            result.memoryMax = {
              status: 'failed',
              error: `Cannot inspect server: ${String(error)}`,
            };
          }
        }
        if (!result.memoryMax && memory.action === 'set') {
          try {
            if (!remote) throw new Error('Remote unavailable');
            {
              const data = await queryRemote(remote, instancePath(name, true));
              if (
                typeof data === 'object' &&
                data !== null &&
                'status' in data &&
                data.status === 'Running' &&
                'memory' in data &&
                typeof data.memory === 'object' &&
                data.memory !== null &&
                'total' in data.memory
              )
                before = data.memory.total;
            }
          } catch {
            /* An unavailable observation cannot establish enforcement. */
          }
        }
        await cpuReady;
        if (preflightFailed) {
          if (pendingCpu) {
            pendingCpu.reject(preflightFailure);
          }
          if (cpuPromise) await cpuPromise.catch(() => undefined);
          throw mutationFailure('not-applied', preflightFailure);
        }
        if (cpuPromise && !pendingCpu) await cpuPromise;
        let combinedFailure = false;
        try {
          if (!result.memoryMax) {
            if (!remote) throw new Error('Remote unavailable');
            if (description === undefined) throw new Error('Instance description unavailable');
            const outcome = await patchInstanceConfig(
              remote,
              name,
              etag,
              {
                ...(pendingCpu?.config ?? {}),
                'limits.memory': memory.action === 'clear' ? '' : expected,
              },
              description,
            );
            if (pendingCpu) {
              pendingCpu.resolve(outcome);
              pendingCpu = undefined;
            }
            if (outcome === 'conflict')
              result.memoryMax = {
                status: 'conflict',
                reason: 'Instance changed since it was read',
              };
            else
              try {
                const observed = await requestLxd(options.exec, remote, instancePath(name));
                if (observed.status !== 200) throw new Error('Post-write instance read failed');
                const envelope: unknown = JSON.parse(observed.body);
                if (
                  typeof envelope !== 'object' ||
                  envelope === null ||
                  !('metadata' in envelope) ||
                  typeof envelope.metadata !== 'object' ||
                  envelope.metadata === null ||
                  !('expanded_config' in envelope.metadata) ||
                  typeof envelope.metadata.expanded_config !== 'object' ||
                  envelope.metadata.expanded_config === null
                )
                  throw new Error('Invalid post-write expanded configuration');
                const effective = (envelope.metadata.expanded_config as Record<string, unknown>)[
                  'limits.memory'
                ];
                if (
                  (envelope.metadata.expanded_config as Record<string, unknown>)[
                    'limits.memory.enforce'
                  ] === 'soft'
                )
                  throw new Error('Post-write memory enforcement is soft');
                if (
                  memory.action === 'clear'
                    ? effective !== undefined && effective !== ''
                    : effective !== expected
                )
                  throw new Error(`Post-write memory configuration differs: ${String(effective)}`);
              } catch (error) {
                throw mutationFailure('indeterminate', error);
              }
          }
        } catch (error) {
          result.memoryMax = { status: 'failed', error: String(error) };
          combinedFailure = pendingCpu !== undefined;
          if (pendingCpu) {
            const cpu = pendingCpu;
            pendingCpu = undefined;
            cpu.reject(error);
          }
          if (isMutationError(error)) {
            if (cpuPromise) await cpuPromise.catch(() => undefined);
            throw error;
          }
        }
        if (pendingCpu) {
          const cpu = pendingCpu;
          try {
            if (combinedFailure)
              throw new Error('Combined instance write failed or was indeterminate');
            const outcome = await patchCpu(cpu.etag, cpu.config);
            cpu.resolve(outcome);
          } catch (error) {
            cpu.reject(error);
          }
        }
        if (!result.memoryMax && memory.action === 'clear')
          result.memoryMax = memoryOutcome(undefined, undefined, undefined);
        if (!result.memoryMax) {
          try {
            if (!remote) throw new Error('Remote unavailable');
            const state = await queryRemote(remote, instancePath(name, true));
            if (
              typeof state !== 'object' ||
              state === null ||
              !('status' in state) ||
              state.status !== 'Running'
            ) {
              result.memoryMax = {
                status: 'configured-only',
                reason: 'Instance state is not observed running',
              };
            } else {
              const memoryState = 'memory' in state ? state.memory : undefined;
              const value =
                typeof memoryState === 'object' && memoryState !== null && 'total' in memoryState
                  ? memoryState.total
                  : undefined;
              const resourceData = await queryRemote(
                remote,
                `/1.0/resources?project=${encodeURIComponent(project)}${target}`,
              );
              const hostMemory =
                typeof resourceData === 'object' &&
                resourceData !== null &&
                'memory' in resourceData
                  ? resourceData.memory
                  : undefined;
              const hostTotal =
                typeof hostMemory === 'object' && hostMemory !== null && 'total' in hostMemory
                  ? hostMemory.total
                  : undefined;
              result.memoryMax = memoryOutcome(
                value,
                hostTotal,
                memory.action === 'set' ? memory.value : undefined,
                before,
              );
            }
          } catch (error) {
            result.memoryMax = {
              status: 'configured-only',
              reason: `Cannot observe memory.max: ${String(error)}`,
            };
          }
        }
      }
      if (cpuPromise) result.cpuWeight = await cpuPromise;
      const parsed = parseApplyResult(result);
      if (!parsed.ok) throw new Error(parsed.error);
      return parsed.value;
    },
  };
  const driver = {
    /** Report requested and implicitly created resources; never modify existing objects. Success requires a ready read-back matching every listed key in the requested project.
     * @throws LxdAmbientUnsupportedError Always in ambient CLI mode.
     */
    prepare(profile: ParsedNodeProfile) {
      return prepareLxd(
        async (request) => {
          if (
            request.command === 'lxc' &&
            request.args?.includes('--request') &&
            request.args.includes('POST')
          ) {
            await command(request.args);
            return { exitCode: 0, signal: null, stdout: '', stderr: '' };
          }
          return options.exec(scopeRequest(request));
        },
        project,
        profile,
      );
    },
    /** Apply settings conditionally and report observed enforcement. */
    apply: (name: string, request: ParsedApplyRequest) => settingsOperations.apply(name, request),
    /** Provider implemented by this driver. */
    kind: 'lxd',
    /** Configurable LXD mechanisms; availability on a node is not probed. */
    capabilities(): readonly string[] {
      return ['cpu-share', 'disk-io', 'memory-throttle', 'pause', 'cpu-cap', 'memory-cap'];
    },
    /**
     * Export without snapshots, replacing the destination only on success.
     * The destination parent must resolve to the same directory throughout
     * staging and publication.
     */
    async export(name: string, archive: string): Promise<void> {
      validateInstanceName(name);
      if (!archive) throw new TypeError('Invalid archive path');
      // The private staging directory is created inside the destination's
      // parent, so publication is a same-filesystem rename.
      const result = await run({
        command: 'sh',
        args: [
          '-c',
          exportScript,
          'container-pods-export',
          connection ? `${connection.remote}:${name}` : name,
          archive,
          project,
          posix.dirname(archive),
        ],
      });
      if (result.exitCode !== 0) throw new Error(`lxc export failed: ${result.stderr}`);
    },
    /** Import a node-local archive into the caller-selected storage pool. */
    async import(archive: string, name: string, storage: string): Promise<void> {
      validateInstanceName(name);
      if (!archive || archive.startsWith('-') || !storage || storage.startsWith('-')) {
        throw new TypeError('Invalid archive path or storage pool');
      }
      await command(['import', '--storage', storage, '--', archive, name]);
    },
    /** Observe the LXD inventory. */
    async list(): Promise<PodInfo[]> {
      const result = await run({ command: 'lxc', args: ['list', '--format', 'json'] });
      if (result.exitCode !== 0) throw new Error(`lxc failed: ${result.stderr}`);
      const pods = parseInventory(result.stdout);
      const observed = await Promise.all(pods.map((pod) => getInstance(pod.name)));
      return observed.filter((pod): pod is PodInfo => pod !== undefined);
    },
    /**
     * Observe one instance. Undefined is a point-in-time absence subject to LXD permissions.
     * Throws LxdWrongInstanceTypeError for another type and LxdInventoryError for untrustworthy inventory.
     */
    async get(name: string): Promise<PodInfo | undefined> {
      validateInstanceName(name);
      return getInstance(name);
    },
    /**
     * Require an exact container observation. Throws LxdInstanceNotFoundError for point-in-time
     * absence subject to LXD permissions, LxdWrongInstanceTypeError for another type, and
     * LxdInventoryError for untrustworthy inventory.
     */
    async requireInstance(name: string): Promise<PodInfo> {
      validateInstanceName(name);
      const instance = await getInstance(name);
      if (!instance) throw new LxdInstanceNotFoundError(name, project);
      return instance;
    },
    /** Read counters as reported by the node, omitting unavailable values.
     * @throws LxdAmbientUnsupportedError Always in ambient CLI mode.
     */
    async samples(name: string): Promise<PodSample> {
      validateInstanceName(name);
      const result = await run({
        command: 'lxc',
        args: [
          'query',
          `/1.0/instances/${encodeURIComponent(name)}/state?project=${encodeURIComponent(project)}`,
        ],
      });
      if (result.exitCode !== 0) throw new Error(`lxc failed: ${result.stderr}`);
      return parseSample(result.stdout);
    },
    /** Observe unfinished LXD operations referring to this instance.
     * @throws LxdAmbientUnsupportedError Always in ambient CLI mode.
     */
    async pendingOperations(
      name: string,
      options?: LxdPendingOperationOptions,
    ): Promise<{ pending: boolean; skipped: number }> {
      validateInstanceName(name);
      let result: ExecResult;
      try {
        result = await run({
          command: 'lxc',
          args: ['operation', 'list', '--format=json'],
        });
      } catch {
        throw new LxdOperationObservationError('read-failed');
      }
      if (result.exitCode !== 0 || result.signal)
        throw new LxdOperationObservationError('read-failed');
      try {
        return hasPendingOperation(result.stdout, name, project, options);
      } catch (error) {
        if (error instanceof LxdOperationObservationError) throw error;
        throw new LxdOperationObservationError('invalid-response');
      }
    },
    /**
     * Override the selected NIC's IPv4 address; reject instance and profile API
     * changes fenced by the instance ETag with LxdConflictError. Profile data
     * contributes to the ETag at check time but can change before the server
     * reloads it. LXD internal writers can bypass the update lock: for example,
     * a DevLXD update to volatile.last_state.ready can be reverted by this write.
     * That race is outside the guarantee; the ETag also excludes description.
     * Verify the expanded NIC after the write; an unverifiable write may already
     * have committed.
     * https://github.com/canonical/lxd/issues/18833
     * https://github.com/canonical/lxd/blob/lxd-5.21.11/lxd/devlxd.go#L114-L142
     * https://github.com/canonical/lxd/blob/lxd-5.21.11/lxd/instance_patch.go#L81-L108
     * https://github.com/canonical/lxd/blob/lxd-5.21.11/lxd/instance/drivers/driver_common.go#L333-L367
     * @throws LxdAmbientUnsupportedError Always in ambient CLI mode.
     */
    async pinIPv4(name: string, settings: { device: string; address: string }): Promise<void> {
      validateInstanceName(name);
      if (
        !settings.device ||
        settings.device.startsWith('-') ||
        /[\s\p{Cc}]/u.test(settings.device) ||
        isIP(settings.address) !== 4
      )
        throw new TypeError('Invalid NIC or IPv4 address');
      const path = `/1.0/instances/${encodeURIComponent(name)}?project=${encodeURIComponent(project)}`;
      const remote = explicitRemote ?? (await resolveLxdRemote(options.exec));
      await verifyLxdIdentity(options.exec, remote, project, connection?.remote);
      const result = await requestLxd(options.exec, remote, path);
      if (result.status !== 200 || !result.etag) throw new Error('Instance read lacks ETag');
      const envelope: unknown = JSON.parse(result.body);
      if (typeof envelope !== 'object' || envelope === null || !('metadata' in envelope))
        throw new Error('Invalid LXD response');
      const data: unknown = envelope.metadata;
      if (typeof data !== 'object' || data === null || Array.isArray(data))
        throw new Error('Invalid LXD instance');
      const record = data as Record<string, unknown>;
      const location = typeof record['location'] === 'string' ? record['location'] : undefined;
      await requireConditionalInstanceWrites(options.exec, remote, project, location);
      if (typeof record['description'] !== 'string')
        throw new Error('Invalid instance description');
      const local = record['devices'];
      const expanded = record['expanded_devices'];
      if (
        typeof local !== 'object' ||
        local === null ||
        Array.isArray(local) ||
        typeof expanded !== 'object' ||
        expanded === null ||
        Array.isArray(expanded)
      )
        throw new Error('Invalid LXD devices');
      const device = Object.hasOwn(expanded, settings.device)
        ? (expanded as Record<string, unknown>)[settings.device]
        : undefined;
      if (
        typeof device !== 'object' ||
        device === null ||
        Array.isArray(device) ||
        (device as Record<string, unknown>)['type'] !== 'nic'
      )
        throw new Error('Selected device is not a NIC');
      const ownDevice: unknown = Object.hasOwn(local, settings.device)
        ? (local as Record<string, unknown>)[settings.device]
        : undefined;
      if (
        ownDevice !== undefined &&
        (typeof ownDevice !== 'object' || ownDevice === null || Array.isArray(ownDevice))
      )
        throw new Error('Invalid local LXD device');
      let response;
      if (!/^"[\x21\x23-\x7e\x80-\xff]*"$/.test(result.etag)) throw new TypeError('Invalid ETag');
      try {
        response = await requestLxd(options.exec, remote, path, {
          etag: result.etag,
          body: JSON.stringify({
            description: record['description'],
            devices: {
              ...local,
              [settings.device]: { ...(ownDevice ?? device), 'ipv4.address': settings.address },
            },
          }),
        });
      } catch (error) {
        throw mutationFailure('indeterminate', error);
      }
      const refusal = lxdRefusal(response);
      if (response.status === 412 && refusal !== undefined)
        throw markProviderFailure(new LxdConflictError(), 'failed');
      if (response.status < 200 || response.status >= 300)
        throw mutationFailure(
          refusal === undefined ? 'indeterminate' : 'failed',
          new Error(`LXD write HTTP ${String(response.status)}: ${response.body}`),
        );
      try {
        await waitLxdOperation(options.exec, remote, project, response.body);
        const observed = await requestLxd(options.exec, remote, path);
        if (observed.status !== 200) throw new Error('Post-write instance read failed');
        const envelope: unknown = JSON.parse(observed.body);
        if (
          typeof envelope !== 'object' ||
          envelope === null ||
          !('metadata' in envelope) ||
          typeof envelope.metadata !== 'object' ||
          envelope.metadata === null ||
          !('expanded_devices' in envelope.metadata) ||
          typeof envelope.metadata.expanded_devices !== 'object' ||
          envelope.metadata.expanded_devices === null ||
          !Object.hasOwn(envelope.metadata.expanded_devices, settings.device)
        )
          throw new Error('Post-write NIC unavailable');
        const device: unknown = (envelope.metadata.expanded_devices as Record<string, unknown>)[
          settings.device
        ];
        if (
          typeof device !== 'object' ||
          device === null ||
          !('type' in device) ||
          device.type !== 'nic' ||
          !('ipv4.address' in device) ||
          device['ipv4.address'] !== settings.address
        )
          throw new Error('Post-write NIC address differs');
      } catch (error) {
        throw mutationFailure('indeterminate', error);
      }
    },
    /** Read the configured address on a selected LXD NIC. */
    async getPinnedIPv4(name: string, device: string): Promise<string> {
      validateInstanceName(name);
      if (!device || device.startsWith('-') || /[\s\p{Cc}]/u.test(device))
        throw new TypeError('Invalid NIC');
      const result = await run({
        command: 'lxc',
        args: ['config', 'device', 'get', '--', name, device, 'ipv4.address'],
      });
      if (result.exitCode !== 0) throw new Error(`lxc failed: ${result.stderr}`);
      return result.stdout.trim();
    },
    /** Attach a caller-specified node path as a disk device. */
    async addDiskDevice(
      name: string,
      device: string,
      mount: { readonly source: string; readonly target: string; readonly readonly?: boolean },
    ): Promise<void> {
      validateInstanceName(name);
      validateDeviceName(device);
      if (
        !mount.source.startsWith('/') ||
        !mount.target.startsWith('/') ||
        /\p{Cc}/u.test(mount.source + mount.target)
      )
        throw new TypeError('Invalid disk path');
      const { type, ...fields } = diskDefinition(mount);
      await command([
        'config',
        'device',
        'add',
        name,
        device,
        type,
        ...Object.entries(fields).map(([key, value]) => `${key}=${value}`),
      ]);
    },
    /** Forward one node loopback TCP port to the same guest loopback port. */
    async addProxyDevice(name: string, device: string, port: number): Promise<void> {
      validateInstanceName(name);
      validateDeviceName(device);
      if (!Number.isInteger(port) || port < 1 || port > 65535)
        throw new TypeError('Invalid proxy port');
      const { type, ...fields } = proxyDefinition(port);
      await command([
        'config',
        'device',
        'add',
        name,
        device,
        type,
        ...Object.entries(fields).map(([key, value]) => `${key}=${value}`),
      ]);
    },
    /** Attach the node's TUN character device to the instance. */
    async addTunDevice(name: string): Promise<void> {
      validateInstanceName(name);
      await command([
        'config',
        'device',
        'add',
        '--',
        name,
        'tun',
        'unix-char',
        'source=/dev/net/tun',
        'path=/dev/net/tun',
      ]);
    },
    /** List the instance's device names. */
    async listDevices(name: string): Promise<string[]> {
      validateInstanceName(name);
      const result = await run({
        command: 'lxc',
        args: ['config', 'device', 'list', '--', name],
      });
      if (result.exitCode !== 0) throw new Error(`lxc failed: ${result.stderr}`);
      return result.stdout.split('\n').filter((line) => line.length > 0);
    },
    /** Read effective instance and profile environment configuration. */
    async getConfiguredEnvironment(name: string): Promise<Readonly<Record<string, string>>> {
      validateInstanceName(name);
      const response = await run({ command: 'lxc', args: ['query', instancePath(name)] });
      if (response.exitCode !== 0) throw new Error(`lxc failed: ${response.stderr}`);
      const instance: unknown = JSON.parse(response.stdout);
      if (typeof instance !== 'object' || instance === null || !('expanded_config' in instance))
        throw new Error('Invalid instance configuration');
      return configuredEnvironment(instance.expanded_config);
    },
    /** Persist literal guest environment values through the project-scoped API. */
    async setEnvironment(name: string, entries: Readonly<Record<string, string>>): Promise<void> {
      validateInstanceName(name);
      if (
        Object.entries(entries).some(
          ([key, value]) =>
            !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ||
            typeof value !== 'string' ||
            value.length === 0 ||
            value.includes('\0'),
        )
      )
        throw new TypeError('Invalid environment');
      const config = Object.fromEntries(
        Object.entries(entries).map(([key, value]) => [`environment.${key}`, value]),
      );
      try {
        await command([
          'query',
          instancePath(name),
          '--request',
          'PATCH',
          '--data',
          JSON.stringify({ config }),
          '--wait',
        ]);
      } catch (error) {
        let message = failureMessage(error);
        for (const value of Object.values(config)) {
          if (!value) continue;
          message = message.replaceAll(value, '[redacted]');
          const encoded = JSON.stringify(value).slice(1, -1);
          if (encoded !== value) message = message.replaceAll(encoded, '[redacted]');
        }
        throw mutationFailure(
          isMutationError(error) ? error.outcome : 'indeterminate',
          new Error(message),
        );
      }
    },
    /** Set LXD configuration entries without interpreting their values. */
    async setMetadata(name: string, entries: Readonly<Record<string, string>>): Promise<void> {
      validateInstanceName(name);
      const pairs = Object.entries(entries);
      if (pairs.some(([key]) => key.length === 0 || key.startsWith('-') || key.includes('='))) {
        throw new TypeError('Invalid metadata key');
      }
      if (pairs.length === 0) return;
      try {
        await command([
          'config',
          'set',
          '--',
          name,
          ...pairs.map(([key, value]) => `${key}=${value}`),
        ]);
      } catch (error) {
        throw mutationFailure(
          isCurrentMutationFailure(error) ? error.outcome : 'indeterminate',
          redactFailure(
            error,
            pairs.map(([, value]) => value),
          ),
        );
      }
    },
    /** Run a guest command, preserving its exit status and output. Noninteractive mode defaults to true and can be disabled per call. */
    async exec(
      name: string,
      argv: readonly string[],
      settings: {
        env?: Readonly<Record<string, string>>;
        stdin?: string | Uint8Array;
        signal?: AbortSignal;
        cwd?: string;
        forceNoninteractive?: boolean;
      } = {},
    ): Promise<ExecResult> {
      validateInstanceName(name);
      return run(guestExecRequest(name, argv, settings));
    },
    /** Stream a guest command; noninteractive mode defaults to true and can be disabled per call. */
    async execStream(
      name: string,
      argv: readonly string[],
      settings: {
        env?: Readonly<Record<string, string>>;
        stdin?: string | Uint8Array;
        signal?: AbortSignal;
        cwd?: string;
        forceNoninteractive?: boolean;
      },
      sink: Parameters<StreamingExec>[1],
    ): Promise<Pick<ExecResult, 'exitCode' | 'signal'>> {
      validateInstanceName(name);
      return streamGuest(guestExecRequest(name, argv, settings), sink);
    },
    /** Run a guest command with a pseudo-terminal for lifecycle execution. */
    async execTerminal(
      name: string,
      argv: readonly string[],
      settings: { cwd?: string } = {},
    ): Promise<ExecResult> {
      validateInstanceName(name);
      if (argv.length === 0) throw new TypeError('Guest command is empty');
      return run({
        command: 'lxc',
        args: [
          'exec',
          '--force-interactive',
          ...(settings.cwd === undefined ? [] : ['--cwd', settings.cwd]),
          '--',
          name,
          ...argv,
        ],
      });
    },
    /** Launch an instance only if the caller permits it to run. */
    async launch(image: string, name: string, createOptions?: LxdCreateOptions): Promise<void> {
      validateImage(image);
      validateNewInstanceName(name);
      const config = captureCreationConfig(createOptions);
      const signal = createOptions?.signal;
      signal?.throwIfAborted();
      await fence(name);
      await createInstance('launch', image, name, config, signal);
    },
    /** Create an instance without starting it. */
    async create(image: string, name: string, createOptions?: LxdCreateOptions): Promise<void> {
      await createStopped(image, name, createOptions);
    },
    /** Create with explicit initial configuration for structural template drivers. */
    async createWithOptions(
      image: string,
      name: string,
      createOptions: LxdCreateOptions,
    ): Promise<void> {
      await createStopped(image, name, createOptions);
    },
    /** Start a stopped instance or unfreeze a frozen one after consulting the fence.
     * @throws LxdAmbientUnsupportedError In ambient CLI mode when an expected instance identity is supplied.
     */
    async start(name: string, options?: PodIdentityOptions): Promise<void> {
      const selectedFence = selectFence();
      const expected = options?.expectedInstanceId;
      const captured = expected === undefined ? undefined : { expectedInstanceId: expected };
      if (!selectedFence.identity) await fence(name, undefined, selectedFence);
      await checkIdentity(name, captured);
      const observed = selectedFence.identity
        ? (expected ?? (await getInstance(name))?.instanceId)
        : expected;
      if (selectedFence.identity) await fence(name, observed, selectedFence);
      let current;
      try {
        current =
          observed === undefined && !selectedFence.identity
            ? await readInstanceRow(name)
            : await readExactInstance(name);
      } catch (error) {
        if (observed !== undefined && isErrorType(error, LxdWrongInstanceTypeError))
          throw new PodReplacedError(observed, undefined);
        throw error;
      }
      if (!current) throw new LxdInstanceNotFoundError(name, project);
      if (observed !== undefined && current.pod.instanceId !== observed)
        throw new PodReplacedError(observed, current.pod.instanceId);
      const stateful = current.fields['stateful'];
      if (stateful !== undefined && typeof stateful !== 'boolean')
        throw new Error('Invalid LXD stateful status');
      const action = current.pod.status === 'frozen' ? 'unfreeze' : 'start';
      await command([
        'query',
        instancePath(name, true),
        '--request',
        'PUT',
        '--data',
        JSON.stringify({ action, stateful: action === 'start' && stateful === true }),
        '--wait',
      ]);
    },
    /** Restart an instance only if the caller permits it to run.
     * @throws LxdAmbientUnsupportedError In ambient CLI mode when an expected instance identity is supplied.
     */
    async restart(name: string, options?: PodIdentityOptions): Promise<void> {
      const selectedFence = selectFence();
      const expected = options?.expectedInstanceId;
      const captured = expected === undefined ? undefined : { expectedInstanceId: expected };
      if (!selectedFence.identity) await fence(name, undefined, selectedFence);
      await checkIdentity(name, captured);
      const observed = selectedFence.identity
        ? (expected ?? (await getInstance(name))?.instanceId)
        : expected;
      if (selectedFence.identity) await fence(name, observed, selectedFence);
      await checkIdentity(
        name,
        observed === undefined ? undefined : { expectedInstanceId: observed },
      );
      await command([
        'query',
        instancePath(name, true),
        '--request',
        'PUT',
        '--data',
        '{"action":"restart"}',
        '--wait',
      ]);
    },
    /** Freeze a running instance.
     * @throws LxdAmbientUnsupportedError In ambient CLI mode when an expected instance identity is supplied.
     */
    async pause(name: string, options?: PodIdentityOptions): Promise<void> {
      validateInstanceName(name);
      await checkIdentity(name, options);
      await command([
        'query',
        instancePath(name, true),
        '--request',
        'PUT',
        '--data',
        '{"action":"freeze"}',
        '--wait',
      ]);
    },
    /**
     * Unfreeze a frozen instance. Callers must serialize lifecycle operations
     * for the instance while the state is checked and the request is made.
     * @throws LxdAmbientUnsupportedError Always in ambient CLI mode.
     */
    async resume(name: string, options?: PodIdentityOptions): Promise<void> {
      const selectedFence = selectFence();
      const expected = options?.expectedInstanceId;
      const captured = expected === undefined ? undefined : { expectedInstanceId: expected };
      if (!selectedFence.identity) await fence(name, undefined, selectedFence);
      await checkIdentity(name, captured);
      const observed = selectedFence.identity
        ? (expected ?? (await getInstance(name))?.instanceId)
        : expected;
      if (selectedFence.identity) await fence(name, observed, selectedFence);
      const selected = observed === undefined ? undefined : { expectedInstanceId: observed };
      await checkIdentity(name, selected);
      const path = `/1.0/instances/${encodeURIComponent(name)}/state?project=${encodeURIComponent(project)}`;
      const result = await run({ command: 'lxc', args: ['query', path] });
      if (result.exitCode !== 0) throw new Error(`lxc failed: ${result.stderr}`);
      const state: unknown = JSON.parse(result.stdout);
      await checkIdentity(name, selected);
      if (
        typeof state !== 'object' ||
        state === null ||
        !('status' in state) ||
        state.status !== 'Frozen'
      ) {
        throw new Error('Instance is not frozen');
      }
      await checkIdentity(name, selected);
      await command([
        'query',
        path,
        '--request',
        'PUT',
        '--data',
        '{"action":"unfreeze"}',
        '--wait',
      ]);
    },
    /** Remove an instance without forcing it to stop.
     * @throws LxdAmbientUnsupportedError In ambient CLI mode when an expected instance identity is supplied.
     */
    async remove(name: string, options?: PodIdentityOptions): Promise<void> {
      validateInstanceName(name);
      await checkIdentity(name, options);
      await command(['query', instancePath(name), '--request', 'DELETE', '--wait']);
    },
    /**
     * Remove an instance even if it is running.
     *
     * For an ephemeral instance, removal after the forced stop is confirmed by
     * a project-scoped inventory read. LXD omits instances the caller may not
     * view from that read, so if the caller loses view permission during the
     * call, an instance that survives looks the same to this check as one that
     * was removed.
     * @throws LxdForceRemovePartialError if removal or its observation fails
     * after this call stopped the instance; its cause contains the failure.
     * @throws LxdAmbientUnsupportedError In ambient CLI mode when an expected instance identity is supplied.
     */
    async forceRemove(name: string, options?: PodIdentityOptions): Promise<void> {
      validateInstanceName(name);
      const expected = options?.expectedInstanceId;
      const captured = expected === undefined ? undefined : { expectedInstanceId: expected };
      await checkIdentity(name, captured);
      const result = await run({ command: 'lxc', args: ['query', instancePath(name)] });
      if (result.exitCode !== 0) throw new Error(`lxc failed: ${result.stderr}`);
      const state: unknown = JSON.parse(result.stdout);
      if (
        typeof state !== 'object' ||
        state === null ||
        !('status' in state) ||
        typeof state.status !== 'string' ||
        !('ephemeral' in state) ||
        typeof state.ephemeral !== 'boolean'
      )
        throw new Error('Invalid LXD instance state');
      const stopped = state.status !== 'Stopped';
      if (stopped) {
        await checkIdentity(name, captured);
        await command([
          'query',
          instancePath(name, true),
          '--request',
          'PUT',
          '--data',
          '{"action":"stop","force":true}',
          '--wait',
        ]);
      }
      // An ephemeral instance may already have been deleted by the stop.
      // An observation failure is not proof of absence and must propagate.
      try {
        if (stopped && state.ephemeral && (await getInstance(name)) === undefined) return;
        await checkIdentity(name, captured);
        await command(['query', instancePath(name), '--request', 'DELETE', '--wait']);
      } catch (error) {
        if (stopped) throw new LxdForceRemovePartialError(name, error);
        throw error;
      }
    },
    /** Force an instance to stop.
     * @throws LxdAmbientUnsupportedError In ambient CLI mode when an expected instance identity is supplied.
     */
    async forceStop(name: string, options?: PodIdentityOptions): Promise<void> {
      validateInstanceName(name);
      await checkIdentity(name, options);
      await command([
        'query',
        instancePath(name, true),
        '--request',
        'PUT',
        '--data',
        '{"action":"stop","force":true}',
        '--wait',
      ]);
    },
    /** Request a graceful stop with a caller-chosen timeout, without forcing.
     * @throws LxdAmbientUnsupportedError In ambient CLI mode when an expected instance identity is supplied.
     */
    async stop(
      name: string,
      settings: { timeoutSeconds: number } & PodIdentityOptions,
    ): Promise<void> {
      validateInstanceName(name);
      const { timeoutSeconds, expectedInstanceId } = settings;
      if (!Number.isSafeInteger(timeoutSeconds) || timeoutSeconds <= 0) {
        throw new TypeError('Invalid stop timeout');
      }
      await checkIdentity(
        name,
        expectedInstanceId === undefined ? undefined : { expectedInstanceId },
      );
      await command([
        'query',
        instancePath(name, true),
        '--request',
        'PUT',
        '--data',
        JSON.stringify({ action: 'stop', timeout: timeoutSeconds, force: false }),
        '--wait',
      ]);
    },
  };
  /** Classify failures that occurred before a lifecycle mutation was dispatched. */
  function classify<A extends unknown[], R>(fn: (...args: A) => Promise<R>) {
    return (...args: A): Promise<R> =>
      withMutationContext(async () => {
        try {
          return await fn(...args);
        } catch (error) {
          if (isCurrentMutationFailure(error)) throw error;
          let known = false;
          try {
            known =
              error instanceof StartRefusedError ||
              error instanceof PodReplacedError ||
              error instanceof LxdInstanceNotFoundError ||
              error instanceof LxdWrongInstanceTypeError ||
              error instanceof TypeError;
          } catch {
            /* An opaque rejection remains the original cause. */
          }
          if (known && error instanceof Error) throw markProviderFailure(error, 'not-applied');
          throw mutationFailure('not-applied', error);
        }
      });
  }
  driver.create = classify(driver.create.bind(driver));
  driver.createWithOptions = classify(driver.createWithOptions.bind(driver));
  driver.launch = classify(driver.launch.bind(driver));
  driver.start = classify(driver.start.bind(driver));
  driver.stop = classify(driver.stop.bind(driver));
  driver.forceStop = classify(driver.forceStop.bind(driver));
  driver.restart = classify(driver.restart.bind(driver));
  driver.pause = classify(driver.pause.bind(driver));
  driver.resume = classify(driver.resume.bind(driver));
  driver.remove = classify(driver.remove.bind(driver));
  driver.forceRemove = classify(driver.forceRemove.bind(driver));
  driver.apply = classify(driver.apply.bind(driver));
  driver.setMetadata = classify(driver.setMetadata.bind(driver));
  driver.addDiskDevice = classify(driver.addDiskDevice.bind(driver));
  driver.addProxyDevice = classify(driver.addProxyDevice.bind(driver));
  driver.addTunDevice = classify(driver.addTunDevice.bind(driver));
  driver.setEnvironment = classify(driver.setEnvironment.bind(driver));
  driver.pinIPv4 = classify(driver.pinIPv4.bind(driver));
  driver.prepare = classify(driver.prepare.bind(driver));
  driver.export = classify(driver.export.bind(driver));
  driver.import = classify(driver.import.bind(driver));
  registerGuestUpdateDriver(driver, {
    canStream: typeof options.streamingExec === 'function',
    async open(name, signal) {
      // Every fresh client invocation must address the same remote even if
      // another client changes the default after the final observation.
      const selected = connection
        ? undefined
        : await options.exec({
            command: 'env',
            args: ['LXC_ALIASES=1', 'lxc', 'remote', 'get-default'],
            ...(signal === undefined ? {} : { signal }),
          });
      // The client appends one LF; any preceding character belongs to the alias.
      const remote = connection?.remote ?? selected?.stdout.replace(/\n$/, '') ?? '';
      if (selected && (selected.exitCode !== 0 || selected.signal !== null)) {
        throw new Error('Cannot identify the selected LXD remote');
      }
      // List treats equals signs as filters; the first colon separates the
      // remote from the resource. An empty remote selects the default instead.
      // NUL cannot be passed as an argument to the client process.
      if (remote.length === 0 || /[=:\0]/.test(remote)) {
        throw new TypeError('Invalid LXD remote name for guest update');
      }
      const target = `${remote}:${name}`;
      return {
        observe: async (signal) => (await readExactInstance(name, signal, remote))?.pod,
        observeWithConfig: (signal) => readExactInstance(name, signal, remote),
        apply: classify((request) => settingsOperations.apply(name, request, remote)),
        exec: (argv, settings) => run(guestExecRequest(target, argv, settings)),
        execStream: (argv, settings, sink) =>
          streamGuest(guestExecRequest(target, argv, settings), sink),
      };
    },
  });
  return driver;
}

/** The concrete LXD driver, including exact inventory and noninteractive exec. @public */
export type LxdDriver = ReturnType<typeof createScopedLxdDriver>;
