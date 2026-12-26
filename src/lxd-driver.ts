/** LXD command execution and lifecycle safety boundaries. */
import { createAmbientLxdDriver } from './lxd/ambient-driver.js';
import { captureCreationConfig, captureMetadata, validateImage } from './lxd/creation-input.js';
import type { Exec, ExecResult, StreamingExec } from './exec.js';
import { markLibraryError } from './error-ownership.js';
import { lxdDeadlineContext, LxdOperationDeadlineError, withLxdDeadline } from './lxd/deadline.js';
import {
  dispatchMutation,
  finalizeMutationFailure,
  observeExecutor,
  observeInput,
  mutationCheckpoint,
  structuredRefusal,
  wrapMutation,
} from './invocation-boundary.js';
import {
  providerDiagnosticText,
  isProviderError,
  providerError,
  parseProviderJson,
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
import {
  LxdInventoryError,
  LxdWrongInstanceTypeError,
  parseExactInventory,
  parseInventory,
} from './lxd/inventory.js';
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
import {
  LxdCompletedOperationError,
  LxdRequestTimeoutError,
  LxdWaitError,
  lxdRefusal,
  requestLxd,
  waitLxdOperation,
  writeLxd,
} from './lxd/http.js';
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

/** An instance changed after it was read, so the conditional write was refused. @public */
export class LxdConflictError extends Error {
  /** Report a refused conditional write. */
  constructor() {
    super('LXD instance changed since it was read');
    this.name = 'LxdConflictError';
  }
}

/** Removal failed after this call successfully stopped the instance. @public */
export class LxdForceRemovePartialError extends Error {
  /** Preserve the failure after a successful stop. */
  constructor(
    /** Instance stopped before the removal failed. */
    readonly instanceName: string,
    cause: unknown,
  ) {
    super(`LXD removal failed after stopping ${instanceName}`, { cause });
    this.name = 'LxdForceRemovePartialError';
  }
}

/** Configuration and cancellation scoped to the initial instance creation. @public */
export interface LxdCreateOptions {
  /**
   * Nonempty values stored at creation. Keys start with `user.` followed by at
   * least one character, without `=`, NUL or unpaired surrogates. Values must
   * not contain NUL or unpaired surrogates.
   */
  readonly config?: Readonly<Record<string, string>>;
  /** Cancels the client command; cancellation after dispatch leaves its outcome unknown. */
  readonly signal?: AbortSignal;
}

/**
 * A dispatched create may have succeeded despite the missing successful reply.
 * Choose a unique user configuration token before creation and use resolveCreation
 * to compare it with the observed pod; retain the observed instanceId for fencing.
 * @public
 */
export class LxdCreateIndeterminateError extends Error {
  /** Dispatch evidence assigned by the public mutation boundary. */
  declare readonly outcome: 'indeterminate';
  /** Preserve evidence of an unconfirmed creation request. */
  constructor(
    /** Creation operation whose outcome is uncertain. */
    readonly operation: 'create' | 'launch',
    /** Requested instance name. */
    readonly instanceName: string,
    /** Project selected for the request. */
    readonly project: string,
    cause?: unknown,
    /** Untrusted provider output, which may contain submitted configuration. */
    readonly providerDiagnostic?: unknown,
  ) {
    super(`LXD ${operation} outcome is indeterminate for ${instanceName} in project ${project}`, {
      cause,
    });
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

/** A successful exact inventory observation found no instance. @public */
export class LxdInstanceNotFoundError extends Error {
  /** Identify the instance absent from the selected project. */
  constructor(
    /** Name absent from the exact inventory observation. */
    readonly instanceName: string,
    /** Project in which the name was observed. */
    readonly project: string,
  ) {
    super(`LXD instance ${instanceName} not found`);
    this.name = 'LxdInstanceNotFoundError';
  }
}

/** The selected daemon does not contain the requested image. @public */
export class LxdImageNotFoundError extends Error {
  /** Identify the image absent from the selected daemon. */
  constructor(
    /** Image reference absent from the selected daemon. */
    readonly image: string,
  ) {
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
        : 'LXD memory observation is ambiguous',
    ...(requested === undefined
      ? {}
      : { providerDiagnostic: JSON.stringify({ value, before, hostTotal }) }),
  };
}

/** Image references must remain a single positional operand. */
/** An HTTP rejection confirms the instance update was not accepted. */

/** Dependencies required to run LXD commands. @public */
export interface ScopedLxdDriverOptions {
  /** Positive finite milliseconds per daemon step; guest commands are excluded. Omitted means unbounded. */
  readonly operationTimeoutMs?: number;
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
    /** Excludes the ambient connection variant. */
    readonly kind?: never;
    /** Client alias selecting the intended daemon. */
    readonly remote: string;
    /** Authenticated endpoint on the executor's node. */
    readonly endpoint:
      | {
          /** Select a local Unix socket. */
          readonly kind: 'unix';
          /** Absolute path to the daemon socket. */
          readonly socketPath: string;
        }
      | {
          /** Select an authenticated HTTPS endpoint. */
          readonly kind: 'https';
          /** HTTPS endpoint of the selected daemon. */
          readonly url: string;
          /** Client certificate available on the executor's node. */
          readonly clientCertPath: string;
          /** Client private key available on the executor's node. */
          readonly clientKeyPath: string;
          /** Certificate used to authenticate the server. */
          readonly serverCertPath: string;
        };
  };
  /** Authorizes starting by name before any lifecycle observation. */
  readonly canStart: (name: string) => boolean | Promise<boolean>;
  /** Opt-in identity-aware fence; may read pod state before it runs. */
  readonly canStartIdentity?: (pod: PodStartIdentity) => boolean | Promise<boolean>;
}

/** Options selecting the destination from the client's configuration per call. @public */
export type AmbientLxdDriverOptions = Pick<
  ScopedLxdDriverOptions,
  'exec' | 'streamingExec' | 'canStart'
> & {
  /** Delegate destination selection to the client on each invocation. */
  readonly connection: import('./lxd/ambient-connection.js').AmbientLxdConnection;
  /** Project selection belongs to the ambient client. */
  readonly project?: never;
  /** Identity-aware fencing requires a scoped connection. */
  readonly canStartIdentity?: never;
  /** Operation deadlines require a scoped connection. */
  readonly operationTimeoutMs?: never;
};

/** Dependencies and mutually exclusive destination selection for the LXD driver. @public */
export type LxdDriverOptions = ScopedLxdDriverOptions | AmbientLxdDriverOptions;

/**
 * Construct an LXD driver using the caller's node executor and start fence.
 * Ambient CLI selection delegates the destination to each invocation of the trusted client.
 * In scoped modes, replacement can occur between the final identity observation and the LXD request, so callers must serialize lifecycle operations.
 * Each request uses the daemon resolved by the caller's client configuration; identity guarantees assume it remains stable while operations are pending.
 * Explicit denial of root volume visibility omits the identity; an identity-conditional operation then refuses.
 * @public
 */
export function createLxdDriver(options: LxdDriverOptions): LxdDriver {
  const timeout = (options as ScopedLxdDriverOptions).operationTimeoutMs;
  if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0))
    throw new TypeError('Invalid LXD operation timeout');
  if (options.connection?.kind === 'ambient-cli') {
    if (
      timeout !== undefined ||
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
  const operationTimeoutMs = options.operationTimeoutMs;
  const transport: Exec = (request) =>
    operationTimeoutMs === undefined
      ? observeExecutor(() => options.exec(request))
      : withLxdDeadline(operationTimeoutMs, request.signal, (signal) =>
          observeExecutor(() => options.exec({ ...request, signal })),
        );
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
  const run: Exec = (request) => transport(scopeRequest(request));
  /** Bound each dispatched CLI step while leaving unbounded callers unchanged. */
  const mutateCli: Exec = (request) => {
    const expired = lxdDeadlineContext.getStore()?.expired;
    if (expired) return Promise.reject(expired);
    return dispatchMutation(() =>
      operationTimeoutMs === undefined
        ? transport(request)
        : withLxdDeadline(operationTimeoutMs, request.signal, (signal) =>
            transport({ ...request, signal }),
          ),
    );
  };
  async function command(args: readonly string[]): Promise<void> {
    if (args[0] === 'query' && args.includes('--wait')) {
      const path = args[1];
      const method = args[args.indexOf('--request') + 1];
      const dataIndex = args.indexOf('--data');
      if (!path || !['PUT', 'POST', 'PATCH', 'DELETE'].includes(method ?? ''))
        throw new Error('Invalid LXD mutation request');
      const remote = explicitRemote ?? (await resolveLxdRemote(transport));
      await verifyLxdIdentity(transport, remote, project, connection?.remote);
      const scoped = path.includes('?') ? path : `${path}?project=${encodeURIComponent(project)}`;
      await writeLxd(
        transport,
        remote,
        project,
        scoped,
        method as 'PUT' | 'POST' | 'PATCH' | 'DELETE',
        dataIndex < 0 ? undefined : args[dataIndex + 1],
        operationTimeoutMs,
      );
      return;
    }
    const result = await mutateCli(scopeRequest({ command: 'lxc', args }));
    if (result.signal !== null) throw providerError('lxc interrupted', result.stderr);
    if (result.exitCode !== 0) throw providerError('lxc failed', result.stderr);
  }
  /** Capture the admission policy once so a pending call cannot change policies. */
  function selectFence() {
    const identity = options.canStartIdentity;
    return identity ? { identity } : { legacy: options.canStart };
  }
  async function fence(name: string, instanceId?: string, selected = selectFence()): Promise<void> {
    validateInstanceName(name);
    const pod = { name, ...(instanceId === undefined ? {} : { instanceId }) };
    const permitted = await observeExecutor(() =>
      Promise.resolve(
        selected.identity
          ? selected.identity.call(options, pod)
          : selected.legacy.call(options, name),
      ),
    );
    if (!permitted) throw markLibraryError(new StartRefusedError(name));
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
        transport,
        explicitRemote,
        project,
        connection?.remote,
      );
      signal?.throwIfAborted();
      const suffix = `?project=${encodeURIComponent(project)}`;
      const alias = await requestLxd(
        transport,
        explicitRemote,
        `/1.0/images/aliases/${encodeURIComponent(image)}${suffix}`,
        undefined,
        signal,
      );
      let fingerprint: unknown;
      if (alias.status === 200) {
        const body: unknown = parseProviderJson(alias.body);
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
        if (!/^[a-f0-9]{12,64}$/.test(image))
          throw markLibraryError(new LxdImageNotFoundError(image));
        const result = await requestLxd(
          transport,
          explicitRemote,
          `/1.0/images/${encodeURIComponent(image)}${suffix}`,
          undefined,
          signal,
        );
        if (result.status === 404) throw markLibraryError(new LxdImageNotFoundError(image));
        if (result.status !== 200) throw new Error(`LXD image read HTTP ${String(result.status)}`);
        const body: unknown = parseProviderJson(result.body);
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
        throw markLibraryError(new UnsupportedLxdVersionError('Unsupported LXD server version'));
      const checkpoint = mutationCheckpoint();
      try {
        const result = await requestLxd(
          transport,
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
        if (result.status < 200 || result.status >= 300) {
          const refusal = lxdRefusal(result);
          if (refusal !== undefined)
            throw structuredRefusal(providerError('LXD refused the request', refusal));
          throw providerError('LXD instance write failed', {
            status: result.status,
            body: result.body,
          });
        }
        await waitLxdOperation(
          transport,
          explicitRemote,
          project,
          result.body,
          signal,
          operationTimeoutMs,
        );
      } catch (cause) {
        if (mutationCheckpoint() === checkpoint) throw cause;
        if (finalizeMutationFailure(cause, checkpoint).outcome === 'failed') throw cause;
        throw markLibraryError(new LxdCreateIndeterminateError(operation, name, project, cause));
      }
      return;
    }
    const input = creationInput(config);
    let result: ExecResult;
    try {
      result = await mutateCli(
        scopeRequest({
          command: 'lxc',
          args: [operation === 'create' ? 'init' : 'launch', '--', image, name],
          ...(input === undefined ? {} : { stdin: input }),
          ...(signal === undefined ? {} : { signal }),
        }),
      );
    } catch (cause) {
      throw markLibraryError(new LxdCreateIndeterminateError(operation, name, project, cause));
    }
    if (result.signal !== null)
      throw markLibraryError(
        new LxdCreateIndeterminateError(operation, name, project, undefined, result.stderr),
      );
    if (result.exitCode !== 0) {
      throw markLibraryError(
        new LxdCreateIndeterminateError(operation, name, project, undefined, result.stderr),
      );
    }
  }
  function instancePath(name: string, state = false): string {
    return `/1.0/instances/${encodeURIComponent(name)}${state ? '/state' : ''}?project=${encodeURIComponent(project)}`;
  }
  /** Read a project-scoped API representation through the operation's resolved connection. */
  async function queryRemote(remote: LxdRemote, path: string): Promise<unknown> {
    const response = await requestLxd(transport, remote, path);
    if (response.status !== 200)
      throw providerError('LXD read failed', { status: response.status, body: response.body });
    const envelope = parseProviderJson(response.body);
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
    if (!/^"[\x21\x23-\x7e\x80-\xff]*"$/.test(etag)) throw new Error('Invalid ETag');
    const response = await requestLxd(transport, remote, instancePath(name), {
      etag,
      body: JSON.stringify({ config, description }),
    });
    const refusal = lxdRefusal(response);
    if (response.status === 412 && refusal !== undefined) return 'conflict';
    if (response.status < 200 || response.status >= 300) {
      const failure = providerError('LXD write failed', response.body);
      throw refusal === undefined ? failure : structuredRefusal(failure);
    }
    await waitLxdOperation(
      transport,
      remote,
      project,
      response.body,
      undefined,
      operationTimeoutMs,
    );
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
      throw providerError('lxc failed', result.stderr);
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
    const expected = observeInput(() => options?.expectedInstanceId);
    if (expected === undefined) return;
    let instance: PodInfo | undefined;
    try {
      instance = await getInstance(name);
    } catch (error) {
      if (isErrorType(error, LxdWrongInstanceTypeError))
        throw markLibraryError(new PodReplacedError(expected, undefined));
      throw error;
    }
    if (!instance) throw markLibraryError(new LxdInstanceNotFoundError(name, project));
    if (instance.instanceId !== expected)
      throw markLibraryError(new PodReplacedError(expected, instance.instanceId));
  }

  /** Build identical byte-oriented exec requests for both transports. */
  function guestExecRequest(
    target: string,
    argv: readonly string[],
    settings: Pick<
      Parameters<Exec>[0],
      'stdin' | 'signal' | 'maxCaptureBytes' | 'maxStderrBytes'
    > & {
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
      ...(settings.maxCaptureBytes === undefined
        ? {}
        : { maxCaptureBytes: settings.maxCaptureBytes }),
      ...(settings.maxStderrBytes === undefined ? {} : { maxStderrBytes: settings.maxStderrBytes }),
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
    const config = observeInput(() => captureCreationConfig(options));
    const signal = observeInput(() => options?.signal);
    await createInstance('create', image, name, config, signal);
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
      const deadlineContext = lxdDeadlineContext.getStore();
      if (deadlineContext) deadlineContext.partial = result;
      /** Publish confirmed settings independently of other pending observations. */
      const recordSetting = (
        key: 'memoryMax' | 'cpuWeight',
        value: SettingResult,
      ): SettingResult => {
        result[key] = value;
        return value;
      };
      let remoteRead: Promise<LxdRemote> | undefined;
      const getRemote = (): Promise<LxdRemote> =>
        (remoteRead ??= (async () => {
          const remote = explicitRemote ?? (await resolveLxdRemote(transport, remoteName));
          await verifyLxdIdentity(transport, remote, project, connection?.remote ?? remoteName);
          return remote;
        })());
      const queryPinned = async (path: string): Promise<unknown> => {
        const response = await requestLxd(transport, await getRemote(), path);
        if (response.status !== 200)
          throw providerError('LXD query failed', { status: response.status, body: response.body });
        const envelope = parseProviderJson(response.body);
        if (typeof envelope !== 'object' || envelope === null || !('metadata' in envelope))
          throw new Error('Invalid LXD response');
        return envelope.metadata;
      };
      let instanceRead: Promise<{ instance: unknown; etag: string }> | undefined;
      const readInstance = (): Promise<{ instance: unknown; etag: string }> =>
        (instanceRead ??= (async () => {
          const response = await requestLxd(transport, await getRemote(), instancePath(name));
          if (response.status !== 200 || !response.etag)
            throw new Error('Instance read lacks ETag');
          const envelope = parseProviderJson(response.body);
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
          await requireConditionalInstanceWrites(transport, await getRemote(), project, location);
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
          (request) => transport(scopeRequest(request)),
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
        )
          .then((value) => recordSetting('cpuWeight', value))
          .catch((error: unknown): SettingResult => {
            // The version check precedes every write.
            if (error instanceof UnsupportedLxdVersionError)
              return { status: 'unsupported', reason: error.message };
            throw error;
          })
          .finally(signalCpuReady);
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
      let memoryWritten = false;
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
              : {
                  status: 'failed',
                  error: 'Cannot inspect instance',
                  providerDiagnostic: providerDiagnosticText(error),
                };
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
            if (memory.action === 'set' && (memory.value === 0 || memory.value % alignment !== 0))
              result.memoryMax = {
                status: 'unsupported',
                reason: `Memory must be a positive multiple of ${String(alignment)} bytes`,
              };
          } catch (error) {
            preflightFailure = error;
            preflightFailed = true;
            result.memoryMax = {
              status: 'failed',
              error: 'Cannot inspect server',
              providerDiagnostic: providerDiagnosticText(error),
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
          throw preflightFailure;
        }
        if (cpuPromise && !pendingCpu) await cpuPromise;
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
            else {
              const observed = await requestLxd(transport, remote, instancePath(name));
              if (observed.status !== 200) throw new Error('Post-write instance read failed');
              const envelope = parseProviderJson(observed.body);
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
                throw providerError('Post-write memory configuration differs', effective);
              memoryWritten = true;
              recordSetting('memoryMax', {
                status: 'configured-only',
                reason: 'Live memory enforcement has not been observed',
              });
            }
          }
        } catch (error) {
          result.memoryMax = {
            status: 'failed',
            error: 'Memory update failed',
            providerDiagnostic: providerDiagnosticText(error),
          };
          if (pendingCpu) {
            const cpu = pendingCpu;
            cpu.reject(error);
          }
          if (cpuPromise) await cpuPromise.catch(() => undefined);
          throw error;
        }
        if (pendingCpu) {
          const cpu = pendingCpu;
          try {
            const outcome = await patchCpu(cpu.etag, cpu.config);
            cpu.resolve(outcome);
          } catch (error) {
            cpu.reject(error);
          }
        }
        if (memoryWritten && memory.action === 'clear')
          recordSetting('memoryMax', memoryOutcome(undefined, undefined, undefined));
        if (memoryWritten && memory.action !== 'clear') {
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
              recordSetting('memoryMax', memoryOutcome(value, hostTotal, memory.value, before));
            }
          } catch (error) {
            result.memoryMax = {
              status: 'configured-only',
              reason: 'Cannot observe memory.max',
              providerDiagnostic: providerDiagnosticText(error),
            };
          }
        }
      }
      if (cpuPromise)
        try {
          result.cpuWeight = await cpuPromise;
        } catch (error) {
          // Rejecting here would discard the confirmed memory outcome.
          if (!memoryWritten) throw error;
          result.cpuWeight = {
            status: 'failed',
            error: 'CPU weight update failed',
            providerDiagnostic: providerDiagnosticText(error),
          };
        }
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
          return transport(scopeRequest(request));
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
      const result = await mutateCli({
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
      if (result.exitCode !== 0 || result.signal !== null)
        throw providerError('lxc export failed', result.stderr);
    },
    /**
     * Import a node-local archive into the caller-selected storage pool. LXD
     * archives carry config tokens, so a match after import does not prove the
     * original incarnation. A caller restoring an archive should stamp a fresh token.
     */
    async import(archive: string, name: string, storage: string): Promise<void> {
      validateInstanceName(name);
      if (
        !archive ||
        archive.startsWith('-') ||
        // Without an explicit remote operand, LXD reads a colon-terminated archive as one.
        (!connection && archive.endsWith(':')) ||
        !storage ||
        storage.startsWith('-')
      ) {
        throw new TypeError('Invalid archive path or storage pool');
      }
      await command(['import', '--storage', storage, '--', archive, name]);
    },
    /** Observe the LXD inventory. */
    async list(): Promise<PodInfo[]> {
      const result = await run({ command: 'lxc', args: ['list', '--format', 'json'] });
      if (result.exitCode !== 0) throw providerError('lxc failed', result.stderr);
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
      if (!instance) throw markLibraryError(new LxdInstanceNotFoundError(name, project));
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
      if (result.exitCode !== 0) throw providerError('lxc failed', result.stderr);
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
      const remote = explicitRemote ?? (await resolveLxdRemote(transport));
      await verifyLxdIdentity(transport, remote, project, connection?.remote);
      const result = await requestLxd(transport, remote, path);
      if (result.status !== 200 || !result.etag) throw new Error('Instance read lacks ETag');
      const envelope = parseProviderJson(result.body);
      if (typeof envelope !== 'object' || envelope === null || !('metadata' in envelope))
        throw new Error('Invalid LXD response');
      const data: unknown = envelope.metadata;
      if (typeof data !== 'object' || data === null || Array.isArray(data))
        throw new Error('Invalid LXD instance');
      const record = data as Record<string, unknown>;
      const location = typeof record['location'] === 'string' ? record['location'] : undefined;
      await requireConditionalInstanceWrites(transport, remote, project, location);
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
      if (!/^"[\x21\x23-\x7e\x80-\xff]*"$/.test(result.etag)) throw new TypeError('Invalid ETag');
      const response = await requestLxd(transport, remote, path, {
        etag: result.etag,
        body: JSON.stringify({
          description: record['description'],
          devices: {
            ...local,
            [settings.device]: { ...(ownDevice ?? device), 'ipv4.address': settings.address },
          },
        }),
      });
      const refusal = lxdRefusal(response);
      if (response.status === 412 && refusal !== undefined)
        throw structuredRefusal(markLibraryError(new LxdConflictError()));
      if (response.status < 200 || response.status >= 300) {
        const failure = providerError('LXD write failed', response.body);
        throw refusal === undefined ? failure : structuredRefusal(failure);
      }
      {
        await waitLxdOperation(
          transport,
          remote,
          project,
          response.body,
          undefined,
          operationTimeoutMs,
        );
        const observed = await requestLxd(transport, remote, path);
        if (observed.status !== 200) throw new Error('Post-write instance read failed');
        const envelope = parseProviderJson(observed.body);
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
      if (result.exitCode !== 0) throw providerError('lxc failed', result.stderr);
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
      if (result.exitCode !== 0) throw providerError('lxc failed', result.stderr);
      return result.stdout.split('\n').filter((line) => line.length > 0);
    },
    /** Read effective instance and profile environment configuration. */
    async getConfiguredEnvironment(name: string): Promise<Readonly<Record<string, string>>> {
      validateInstanceName(name);
      const response = await run({ command: 'lxc', args: ['query', instancePath(name)] });
      if (response.exitCode !== 0) throw providerError('lxc failed', response.stderr);
      const instance = parseProviderJson(response.stdout);
      if (typeof instance !== 'object' || instance === null || !('expanded_config' in instance))
        throw new Error('Invalid instance configuration');
      return configuredEnvironment(instance.expanded_config);
    },
    /**
     * Persist literal guest environment values through the project-scoped API.
     * On LXD 5.18 or later, or the 5.0.3 backport, a configuration, device or profile change
     * since the instance was read is refused with LxdConflictError and not retried; older
     * servers can miss such a change. A concurrent description-only edit can be lost.
     */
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
      if (Object.keys(entries).length === 0) return;
      const config = Object.fromEntries(
        Object.entries(entries).map(([key, value]) => [`environment.${key}`, value]),
      );
      // LXD's PATCH clears an omitted description, so send the one just read; the ETag excludes it.
      // https://github.com/canonical/lxd/blob/lxd-5.21.11/lxd/instance_patch.go
      const remote = explicitRemote ?? (await resolveLxdRemote(transport));
      await verifyLxdIdentity(transport, remote, project, connection?.remote);
      const read = await requestLxd(transport, remote, instancePath(name));
      if (read.status !== 200)
        throw providerError('LXD read failed', { status: read.status, body: read.body });
      if (!read.etag) throw new Error('Instance read lacks ETag');
      const envelope = parseProviderJson(read.body);
      const instance =
        typeof envelope === 'object' && envelope !== null && 'metadata' in envelope
          ? envelope.metadata
          : undefined;
      if (
        typeof instance !== 'object' ||
        instance === null ||
        !('description' in instance) ||
        typeof instance.description !== 'string'
      )
        throw new Error('Invalid instance description');
      const outcome = await patchInstanceConfig(
        remote,
        name,
        read.etag,
        config,
        instance.description,
      );
      if (outcome === 'conflict') throw structuredRefusal(markLibraryError(new LxdConflictError()));
    },
    /** Set caller metadata in the `user.*` namespace. */
    async setMetadata(name: string, entries: Readonly<Record<string, string>>): Promise<void> {
      validateInstanceName(name);
      const pairs = Object.entries(captureMetadata(entries));
      if (pairs.length === 0) return;
      await command([
        'config',
        'set',
        '--',
        name,
        ...pairs.map(([key, value]) => `${key}=${value}`),
      ]);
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
      return observeExecutor(() =>
        options.exec(scopeRequest(guestExecRequest(name, argv, settings))),
      );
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
      return observeExecutor(() =>
        options.exec(
          scopeRequest({
            command: 'lxc',
            args: [
              'exec',
              '--force-interactive',
              ...(settings.cwd === undefined ? [] : ['--cwd', settings.cwd]),
              '--',
              name,
              ...argv,
            ],
          }),
        ),
      );
    },
    /**
     * Launch after the caller permits it. Supply a unique user.* config token
     * and use resolveCreation after an uncertain result; retain the observed
     * instanceId for later identity-fenced operations.
     */
    async launch(image: string, name: string, createOptions?: LxdCreateOptions): Promise<void> {
      validateImage(image);
      validateNewInstanceName(name);
      const config = observeInput(() => captureCreationConfig(createOptions));
      const signal = observeInput(() => createOptions?.signal);
      if (signal?.aborted) throw signal.reason;
      await fence(name);
      await createInstance('launch', image, name, config, signal);
    },
    /**
     * Create without starting. Supply a unique user.* config token and use
     * resolveCreation after an uncertain result; retain the observed instanceId
     * for later identity-fenced operations.
     */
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
      const expected = observeInput(() => options?.expectedInstanceId);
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
          throw markLibraryError(new PodReplacedError(observed, undefined));
        throw error;
      }
      if (!current) throw markLibraryError(new LxdInstanceNotFoundError(name, project));
      if (observed !== undefined && current.pod.instanceId !== observed)
        throw markLibraryError(new PodReplacedError(observed, current.pod.instanceId));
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
      const expected = observeInput(() => options?.expectedInstanceId);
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
      const expected = observeInput(() => options?.expectedInstanceId);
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
      if (result.exitCode !== 0) throw providerError('lxc failed', result.stderr);
      const state = parseProviderJson(result.stdout);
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
      const expected = observeInput(() => options?.expectedInstanceId);
      const captured = expected === undefined ? undefined : { expectedInstanceId: expected };
      await checkIdentity(name, captured);
      const result = await run({ command: 'lxc', args: ['query', instancePath(name)] });
      if (result.exitCode !== 0) throw providerError('lxc failed', result.stderr);
      const state = parseProviderJson(result.stdout);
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
        if (stopped)
          throw markLibraryError(
            new LxdForceRemovePartialError(name, finalizeMutationFailure(error).cause),
          );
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
  function classify<A extends unknown[], R>(name: string, fn: (...args: A) => Promise<R>) {
    return wrapMutation(
      `lxd.${name}`,
      async (_boundary, ...args: A) => {
        if (operationTimeoutMs !== undefined) {
          const context: NonNullable<ReturnType<typeof lxdDeadlineContext.getStore>> = {};
          return lxdDeadlineContext.run(context, async () => {
            try {
              const value = await fn(...args);
              if (context.expired) throw context.expired;
              return value;
            } catch (error) {
              if (context.expired)
                throw _boundary.deadline(
                  markLibraryError(
                    new LxdOperationDeadlineError(name, 'not-applied', context.expiredPartial),
                  ),
                );
              throw error;
            }
          });
        }
        return fn(...args);
      },
      (error): error is Error =>
        isProviderError(error) ||
        error instanceof StartRefusedError ||
        error instanceof PodReplacedError ||
        error instanceof LxdInstanceNotFoundError ||
        error instanceof LxdImageNotFoundError ||
        error instanceof LxdForceRemovePartialError ||
        error instanceof LxdWrongInstanceTypeError ||
        error instanceof LxdInventoryError ||
        error instanceof LxdCreateIndeterminateError ||
        error instanceof LxdConflictError ||
        error instanceof LxdCompletedOperationError ||
        error instanceof LxdRequestTimeoutError ||
        error instanceof LxdOperationDeadlineError ||
        error instanceof LxdWaitError ||
        error instanceof UnsupportedLxdVersionError ||
        error instanceof LxdVolumeObservationError ||
        error instanceof LxdOperationObservationError,
    );
  }
  driver.create = classify('create', driver.create.bind(driver));
  driver.createWithOptions = classify('createWithOptions', driver.createWithOptions.bind(driver));
  driver.launch = classify('launch', driver.launch.bind(driver));
  driver.start = classify('start', driver.start.bind(driver));
  driver.stop = classify('stop', driver.stop.bind(driver));
  driver.forceStop = classify('forceStop', driver.forceStop.bind(driver));
  driver.restart = classify('restart', driver.restart.bind(driver));
  driver.pause = classify('pause', driver.pause.bind(driver));
  driver.resume = classify('resume', driver.resume.bind(driver));
  driver.remove = classify('remove', driver.remove.bind(driver));
  driver.forceRemove = classify('forceRemove', driver.forceRemove.bind(driver));
  driver.apply = classify('apply', driver.apply.bind(driver));
  driver.setMetadata = classify('setMetadata', driver.setMetadata.bind(driver));
  driver.addDiskDevice = classify('addDiskDevice', driver.addDiskDevice.bind(driver));
  driver.addProxyDevice = classify('addProxyDevice', driver.addProxyDevice.bind(driver));
  driver.addTunDevice = classify('addTunDevice', driver.addTunDevice.bind(driver));
  driver.setEnvironment = classify('setEnvironment', driver.setEnvironment.bind(driver));
  driver.pinIPv4 = classify('pinIPv4', driver.pinIPv4.bind(driver));
  driver.prepare = classify('prepare', driver.prepare.bind(driver));
  driver.export = classify('export', driver.export.bind(driver));
  driver.import = classify('import', driver.import.bind(driver));
  /** Preserve an expired read even when an observation handler translates its error. */
  function boundedRead<A extends unknown[], R>(name: string, fn: (...args: A) => Promise<R>) {
    if (operationTimeoutMs === undefined) return fn;
    return (...args: A): Promise<R> => {
      const context: NonNullable<ReturnType<typeof lxdDeadlineContext.getStore>> = {};
      return lxdDeadlineContext.run(context, async () => {
        try {
          const result = await fn(...args);
          if (context.expired) throw context.expired;
          return result;
        } catch (error) {
          if (context.expired)
            throw markLibraryError(new LxdOperationDeadlineError(name, 'not-applied'));
          throw error;
        }
      });
    };
  }
  driver.list = boundedRead('list', driver.list.bind(driver));
  driver.get = boundedRead('get', driver.get.bind(driver));
  driver.requireInstance = boundedRead('requireInstance', driver.requireInstance.bind(driver));
  driver.samples = boundedRead('samples', driver.samples.bind(driver));
  driver.pendingOperations = boundedRead(
    'pendingOperations',
    driver.pendingOperations.bind(driver),
  );
  driver.getPinnedIPv4 = boundedRead('getPinnedIPv4', driver.getPinnedIPv4.bind(driver));
  driver.listDevices = boundedRead('listDevices', driver.listDevices.bind(driver));
  driver.getConfiguredEnvironment = boundedRead(
    'getConfiguredEnvironment',
    driver.getConfiguredEnvironment.bind(driver),
  );
  registerGuestUpdateDriver(driver, {
    canStream: typeof options.streamingExec === 'function',
    async open(name, signal) {
      // Every fresh client invocation must address the same remote even if
      // another client changes the default after the final observation.
      const selected = connection
        ? undefined
        : await transport({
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
        apply: classify('scopedApply', (request) =>
          settingsOperations.apply(name, request, remote),
        ),
        exec: (argv, settings) =>
          observeExecutor(() =>
            options.exec(scopeRequest(guestExecRequest(target, argv, settings))),
          ),
        execStream: (argv, settings, sink) =>
          streamGuest(guestExecRequest(target, argv, settings), sink),
      };
    },
  });
  return driver;
}

/** The concrete LXD driver, including exact inventory and noninteractive exec. @public */
export interface LxdDriver {
  /** Report requested and implicitly created resources; never modify existing objects. Success requires a ready read-back matching every listed key in the requested project.
   * @throws LxdAmbientUnsupportedError Always in ambient CLI mode.
   */
  prepare(profile: ParsedNodeProfile): Promise<import('./lxd/prepare.js').PrepareOutcome[]>;
  /** Apply settings conditionally and report observed enforcement. */
  apply: (name: string, request: ParsedApplyRequest) => Promise<ParsedApplyResult>;
  /** Provider implemented by this driver. */
  kind: string;
  /** Configurable LXD mechanisms; availability on a node is not probed. */
  capabilities(): readonly string[];
  /**
   * Export without snapshots, replacing the destination only on success.
   * The destination parent must resolve to the same directory throughout
   * staging and publication.
   */
  export(name: string, archive: string): Promise<void>;
  /**
   * Import a node-local archive into the caller-selected storage pool. LXD
   * archives carry config tokens, so a match after import does not prove the
   * original incarnation. A caller restoring an archive should stamp a fresh token.
   * Without an explicit connection, an archive path cannot end in a colon.
   */
  import(archive: string, name: string, storage: string): Promise<void>;
  /** Observe the LXD inventory. */
  list(): Promise<PodInfo[]>;
  /**
   * Observe one instance. Undefined is a point-in-time absence subject to LXD permissions.
   * Throws LxdWrongInstanceTypeError for another type and LxdInventoryError for untrustworthy inventory.
   */
  get(name: string): Promise<PodInfo | undefined>;
  /**
   * Require an exact container observation. Throws LxdInstanceNotFoundError for point-in-time
   * absence subject to LXD permissions, LxdWrongInstanceTypeError for another type, and
   * LxdInventoryError for untrustworthy inventory.
   */
  requireInstance(name: string): Promise<PodInfo>;
  /** Read counters as reported by the node, omitting unavailable values.
   * @throws LxdAmbientUnsupportedError Always in ambient CLI mode.
   */
  samples(name: string): Promise<PodSample>;
  /** Observe unfinished LXD operations referring to this instance.
   * @throws LxdAmbientUnsupportedError Always in ambient CLI mode.
   */
  pendingOperations(
    name: string,
    options?: LxdPendingOperationOptions,
  ): Promise<{
    /** Whether a matching unfinished operation was observed. */
    pending: boolean;
    /** Number of operation rows that could not be interpreted. */
    skipped: number;
  }>;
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
  pinIPv4(
    name: string,
    settings: {
      /** NIC device to configure. */
      device: string;
      /** IPv4 address to configure. */
      address: string;
    },
  ): Promise<void>;
  /** Read the configured address on a selected LXD NIC. */
  getPinnedIPv4(name: string, device: string): Promise<string>;
  /** Attach a caller-specified node path as a disk device. */
  addDiskDevice(
    name: string,
    device: string,
    mount: {
      /** Node-local source path. */
      readonly source: string;
      /** Container destination path. */
      readonly target: string;
      /** Whether the mount denies writes. */
      readonly readonly?: boolean;
    },
  ): Promise<void>;
  /** Forward one node loopback TCP port to the same guest loopback port. */
  addProxyDevice(name: string, device: string, port: number): Promise<void>;
  /** Attach the node's TUN character device to the instance. */
  addTunDevice(name: string): Promise<void>;
  /** List the instance's device names. */
  listDevices(name: string): Promise<string[]>;
  /** Read effective instance and profile environment configuration. */
  getConfiguredEnvironment(name: string): Promise<Readonly<Record<string, string>>>;
  /**
   * Persist literal guest environment values in the configured project; ambient mode uses the CLI's current project context.
   * In scoped mode on LXD 5.18 or later, or the 5.0.3 backport, a configuration, device or profile
   * change since the instance was read is refused with LxdConflictError and not retried; older
   * servers can miss such a change. A concurrent description-only edit can be lost.
   */
  setEnvironment(name: string, entries: Readonly<Record<string, string>>): Promise<void>;
  /**
   * Set metadata whose keys start with `user.` followed by at least one character,
   * without `=`, NUL or unpaired surrogates. Use `apply` for supported resource
   * settings and `setEnvironment` for guest environment variables.
   */
  setMetadata(name: string, entries: Readonly<Record<`user.${string}`, string>>): Promise<void>;
  /** Run a guest command, preserving its exit status and output. Noninteractive mode defaults to true and can be disabled per call. */
  exec(
    name: string,
    argv: readonly string[],
    settings?: {
      /** Environment entries added to the guest command. */
      env?: Readonly<Record<string, string>>;
      /** Input supplied to the guest command. */
      stdin?: string | Uint8Array;
      /** Cancellation of the client request. */
      signal?: AbortSignal;
      /** Guest working directory. */
      cwd?: string;
      /** Whether to force noninteractive execution. */
      forceNoninteractive?: boolean;
    },
  ): Promise<ExecResult>;
  /** Stream a guest command; noninteractive mode defaults to true and can be disabled per call. */
  execStream(
    name: string,
    argv: readonly string[],
    settings: {
      /** Environment entries added to the guest command. */
      env?: Readonly<Record<string, string>>;
      /** Input supplied to the guest command. */
      stdin?: string | Uint8Array;
      /** Cancellation of the client request. */
      signal?: AbortSignal;
      /** Guest working directory. */
      cwd?: string;
      /** Whether to force noninteractive execution. */
      forceNoninteractive?: boolean;
    },
    sink: Parameters<StreamingExec>[1],
  ): Promise<Pick<ExecResult, 'exitCode' | 'signal'>>;
  /** Run a guest command with a pseudo-terminal for lifecycle execution. */
  execTerminal(
    name: string,
    argv: readonly string[],
    settings?: {
      /** Guest working directory for the terminal command. */
      cwd?: string;
    },
  ): Promise<ExecResult>;
  /**
   * Launch after the caller permits it. Supply a unique user.* config token
   * and use resolveCreation after an uncertain result; retain the observed
   * instanceId for later identity-fenced operations.
   */
  launch(image: string, name: string, createOptions?: LxdCreateOptions): Promise<void>;
  /**
   * Create without starting. Supply a unique user.* config token and use
   * resolveCreation after an uncertain result; retain the observed instanceId
   * for later identity-fenced operations.
   */
  create(image: string, name: string, createOptions?: LxdCreateOptions): Promise<void>;
  /** Create with explicit initial configuration for structural template drivers. */
  createWithOptions(image: string, name: string, createOptions: LxdCreateOptions): Promise<void>;
  /** Start a stopped instance or unfreeze a frozen one after consulting the fence.
   * @throws LxdAmbientUnsupportedError In ambient CLI mode when an expected instance identity is supplied.
   */
  start(name: string, options?: PodIdentityOptions): Promise<void>;
  /** Restart an instance only if the caller permits it to run.
   * @throws LxdAmbientUnsupportedError In ambient CLI mode when an expected instance identity is supplied.
   */
  restart(name: string, options?: PodIdentityOptions): Promise<void>;
  /** Freeze a running instance.
   * @throws LxdAmbientUnsupportedError In ambient CLI mode when an expected instance identity is supplied.
   */
  pause(name: string, options?: PodIdentityOptions): Promise<void>;
  /**
   * Unfreeze a frozen instance. Callers must serialize lifecycle operations
   * for the instance while the state is checked and the request is made.
   * @throws LxdAmbientUnsupportedError Always in ambient CLI mode.
   */
  resume(name: string, options?: PodIdentityOptions): Promise<void>;
  /** Remove an instance without forcing it to stop.
   * @throws LxdAmbientUnsupportedError In ambient CLI mode when an expected instance identity is supplied.
   */
  remove(name: string, options?: PodIdentityOptions): Promise<void>;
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
  forceRemove(name: string, options?: PodIdentityOptions): Promise<void>;
  /** Force an instance to stop.
   * @throws LxdAmbientUnsupportedError In ambient CLI mode when an expected instance identity is supplied.
   */
  forceStop(name: string, options?: PodIdentityOptions): Promise<void>;
  /** Request a graceful stop with a caller-chosen timeout, without forcing.
   * @throws LxdAmbientUnsupportedError In ambient CLI mode when an expected instance identity is supplied.
   */
  stop(
    name: string,
    settings: {
      /** Maximum graceful stop wait in seconds. */
      timeoutSeconds: number;
    } & PodIdentityOptions,
  ): Promise<void>;
}

/** The published interface must continue to describe the concrete driver in both directions. */
type AssertLxdDriverShape<T extends true> = T;
// The type is intentionally compile-time only; it must not add runtime behavior.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type LxdDriverShapeMatches = AssertLxdDriverShape<
  [LxdDriver] extends [ReturnType<typeof createScopedLxdDriver>]
    ? [ReturnType<typeof createScopedLxdDriver>] extends [LxdDriver]
      ? true
      : false
    : false
>;
/** Each published method's parameter tuple must match the implementation's tuple. */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type LxdDriverParametersMatch = AssertLxdDriverShape<
  {
    [K in keyof LxdDriver]: LxdDriver[K] extends (...args: infer A) => unknown
      ? ReturnType<typeof createScopedLxdDriver>[K] extends (...args: infer B) => unknown
        ? [A] extends [B]
          ? [B] extends [A]
            ? true
            : false
          : false
        : false
      : true;
  }[keyof LxdDriver] extends true
    ? true
    : false
>;
