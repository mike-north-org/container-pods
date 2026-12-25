/** Beta Docker Engine composition. Each writer owns one invocation boundary. */
import { dockerBuild, type DockerBuildOptions } from './docker/build.js';
import { dockerHooks, type DockerHookStep } from './docker/hooks.js';
import type { DockerTemplatePlan } from './docker/template.js';
import type { TemplateMount } from './template.js';
import type { DockerInspectionOptions } from './docker/inspect.js';
import type { ParsedApplyResult, ParsedApplyRequest } from './settings.js';
import type {
  PodDriver,
  PodIdentityOptions,
  PodInfo,
  PodPendingOperations,
  PodSample,
  PodStartIdentity,
} from './pod-driver.js';
import { dockerAdmission, type DockerExecOptions } from './docker/admission.js';
import { dockerLifecycle } from './docker/lifecycle.js';
import { dockerObservations } from './docker/observations.js';
import { dockerApply } from './docker/memory.js';
import { option } from './docker/transport.js';

/** Metadata published atomically in visible Engine labels. @beta */
export interface DockerCreateOptions extends PodIdentityOptions {
  /** Immutable initial values. Use a unique non-secret creation token. */
  readonly metadata?: Readonly<Record<string, string>>;
}
/** Force paths still require the selected publication. @beta */
export interface DockerForceOptions extends PodIdentityOptions {
  /** Discard pending registrations without cancelling daemon work. Reconcile before reuse. */
  discardPendingExecs?: boolean;
}
/** Explicit node, ownership, process and resource choices. The helper must share
 * PID and user namespaces with rootful Linux dockerd using cgroup v2 and default runc. @beta */
export interface DockerDriverOptions extends DockerInspectionOptions {
  /** Logical partition of physical container names. */
  namespace: string;
  /** Expected daemon identity confirmed by inspection. */
  daemonId: string;
  /** Explicit systemd placement required for memory updates. */
  cgroupParent?: 'system.slice';
  /** Preserve image defaults or supply the entire workspace argv. */
  command: 'image' | readonly string[];
  /** Signal for graceful shutdown. */
  stopSignal: 'TERM' | 'INT' | 'HUP' | 'QUIT' | 'USR1' | 'USR2';
  /** Restart grace period in positive whole seconds. */
  timeoutSeconds: number;
  /** Decide before admission. Thrown errors are preserved as causes. */
  canStart: (name: string) => boolean | Promise<boolean>;
  /** Optional identity-aware fence in place of canStart. Launch checks name first, then ID. */
  canStartIdentity?: (pod: PodStartIdentity) => boolean | Promise<boolean>;
  /** Trusted absolute path to the local root daemon executable. */
  dockerd: string;
  /** Fresh local, exclusive and quiescent grant per dispatch. Withhold after uncertainty until reconciled. */
  authorize: (name: string) =>
    | false
    | {
        /** The helper runs on the daemon host. */
        local: boolean;
        /** The caller excludes competing writers. */
        exclusive: boolean;
        /** Prior work has settled or been reconciled. */
        quiescent: boolean;
      };
  /** Fresh exact bind tuples for creation and subsequent starts. Return an empty
   * list to deny. Guarantee stable dedicated data sources, trusted contents and
   * no guest-writable ancestors across all grants for the publication lifetime. */
  authorizeBinds?: (name: string) => readonly TemplateMount[];
  /** Combined memory and swap bytes, unlimited swap or disabled updates. */
  memorySwap: number | 'unlimited' | 'disabled';
}

/** Buffered Engine delivery. Descendants can cause output loss even on normal exit. @beta */
export interface DockerExecResult {
  /** Exit corroborated by registration, event and terminal inspection. */
  readonly exitCode: number;
  /** Docker does not establish a guest signal. */
  readonly signal: null;
  /** Text decoded from Engine-delivered stdout only. */
  readonly stdout: string;
  /** Text decoded from Engine-delivered stderr only. */
  readonly stderr: string;
  /** Bytes delivered on stdout, including merged terminal output in TTY mode. */
  readonly stdoutBytes: Uint8Array;
  /** Bytes delivered on stderr, empty for TTY. */
  readonly stderrBytes: Uint8Array;
}

/** Linux cgroup v2 Docker provider. No archive import/export, device management or runtime tmpfs. @beta */
export interface DockerDriver extends PodDriver {
  /** Provider discriminator. */
  readonly kind: 'docker';
  /** Require a full local image ID (.Id, sha256: and 64 lowercase hex digits). Resolve names before calling. Publish immutable creation metadata atomically. Never set the token key later. */
  create(image: string, name: string, options?: DockerCreateOptions): Promise<void>;
  /** Build an approved local context with BuildKit. Returns an image plan pinned
   * to the verified export for createTemplate. No pod is created. Cache and
   * images can remain on failure. Never retry an uncertain build implicitly.
   * RUN uses standard Engine container isolation with no network, host file
   * or socket mounts, daemon credentials or prior build cache. Steps can read
   * and persist the generated DNS resolver file and kernel information such
   * as uname, boot ID, CPU and memory data via system calls, procfs and sysfs
   * outside the approved digest. The normalized base platform must survive export.
   * Each image export including archive and HTTP framing must fit 64 MiB. */
  buildTemplate(plan: DockerTemplatePlan, options: DockerBuildOptions): Promise<DockerTemplatePlan>;
  /** Publish a stopped pod from a parser-owned plan by inspecting its supplied full local image ID (.Id). Checks authority
   * then the name fence before node access. Hooks and remote options are deferred.
   * Only a verified stored memory pair can produce a configured-only outcome.
   * Use a unique non-secret creation token and never overwrite it. */
  createTemplate(
    plan: DockerTemplatePlan,
    name: string,
    options?: DockerCreateOptions,
  ): Promise<{
    /** Full ID of the verified stopped publication. */
    readonly instanceId: string;
    /** Exact outcomes for requested changes, empty when none were requested. */
    readonly settings: ParsedApplyResult;
  }>;
  /** Explicitly run the plan's hooks on the identified running publication.
   * Keep guest account files and configuration stable throughout. Preparation
   * failures reject. Results follow stage order and named peers run together.
   * A nonzero exit other than 130 or a null exit stops later stages. Reconcile
   * uncertainty before further grants. Calls replay hooks, ordinary starts do not. */
  runTemplateHooks(
    plan: DockerTemplatePlan,
    name: string,
    expectedInstanceId: string,
  ): Promise<readonly DockerHookStep[]>;
  /** Require a full local image ID as for create. Create with immutable keys and start only the resulting publication. */
  launch(image: string, name: string, options?: DockerCreateOptions): Promise<void>;
  /** Discard unresolved registrations only by explicit request. */
  forceStop(name: string, options?: DockerForceOptions): Promise<void>;
  /** Explicit discard permits deletion despite pending execs. */
  forceRemove(name: string, options?: DockerForceOptions): Promise<void>;
  /** Read immutable creation labels with the full container ID. */
  observeCreation(name: string, options?: PodIdentityOptions): Promise<PodInfo | undefined>;
  /** Read merged metadata, optionally requiring the full container ID. */
  get: (name: string, options?: PodIdentityOptions) => Promise<PodInfo | undefined>;
  /** Mutable overrides cannot change creation keys. */
  setMetadata(
    name: string,
    entries: Readonly<Record<string, string>>,
    options?: PodIdentityOptions,
  ): Promise<void>;
  /** Each row is independent. Inventory exceeding the 4 MiB reader limit rejects without partial results. */
  list(): Promise<PodInfo[]>;
  /** Negative observations cannot prove quiescence. */
  pendingOperations(name: string, options?: PodIdentityOptions): Promise<PodPendingOperations>;
  /** Cumulative CPU and charged memory only when run continuity is proven. */
  samples(name: string, options?: PodIdentityOptions): Promise<PodSample>;
  /** Only memoryMax set can write. Zero-write labels under forbidden outside change are best effort.
   * After ambiguity reconcile and renew authority, then reapply the same pair against the full ID.
   * This is another write. Only enforced verifies both stored and live limits. */
  apply(
    name: string,
    request: ParsedApplyRequest,
    options?: PodIdentityOptions,
  ): Promise<ParsedApplyResult>;
  /** Base64 stdin, argv, environment and control data must fit a 4 MiB JSON frame.
   * TTY excludes stdin. Combined output is limited to 3 MiB minus 4096 bytes.
   * Overflow after dispatch leaves the outcome indeterminate.
   * A late Engine attach diagnostic can appear in stdout even with a verified
   * process exit. Its bytes are indistinguishable from guest output.
   * A background process holding output open more than two seconds after exit can
   * cause Engine cutoff and lost bytes even with normal exit. After an indeterminate
   * exec withhold new start, restart and resume grants until reconciled. */
  exec(
    name: string,
    argv: readonly string[],
    settings?: DockerExecOptions,
  ): Promise<DockerExecResult>;
}

/** Construct a beta driver without node access. Keep the trusted local socket,
 * private directory and lock files stable for every publication's lifetime.
 * Serialize grants and exclude outside writers. GPU, TUN and IP pinning are unavailable.
 * @beta */
export function createDockerDriver(input: DockerDriverOptions): DockerDriver {
  if (
    typeof option(input, 'authorize') !== 'function' ||
    typeof option(input, 'dockerd') !== 'string'
  )
    throw TypeError('Invalid Docker authority');
  const execute = dockerAdmission(input, 'exec');
  return {
    ...dockerLifecycle(input),
    ...dockerObservations(input),
    buildTemplate: dockerBuild(input),
    runTemplateHooks: dockerHooks(input),
    apply: dockerApply(input),
    async exec(name, argv, settings) {
      // Registration evidence stays private. Each transferable backing store
      // must contain only its own stream, never a slice of a pooled Buffer.
      const { exitCode, signal, stdout, stderr, stdoutBytes, stderrBytes } = await execute(
        name,
        undefined,
        argv,
        settings,
      );
      return {
        exitCode,
        signal,
        stdout,
        stderr,
        stdoutBytes: new Uint8Array(stdoutBytes),
        stderrBytes: new Uint8Array(stderrBytes),
      };
    },
  };
}
