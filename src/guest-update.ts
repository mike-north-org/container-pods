/** Apply explicit ordered changes to a caller-identified running LXD container. */
import type { ExecResult } from './exec.js';
import { providerError } from './mutation-error.js';
import { dispatchMutation, wrapMutation } from './invocation-boundary.js';
import type { LxdDriver } from './lxd-driver.js';
import { LxdAmbientUnsupportedError } from './lxd/ambient-error.js';
import type { PodInfo } from './pod-driver.js';
import {
  checkGuestUpdateSupport,
  guestUpdateDriver,
  type GuestUpdateScope,
} from './lxd/guest-update-driver.js';
import { GuestUpdateFrames } from './lxd/guest-update-protocol.js';
import { guestUpdateSource } from './lxd/guest-update-source.js';
import { LxdWrongInstanceTypeError } from './lxd/inventory.js';
import { validateInstanceName } from './lxd/name.js';

/** Publish one regular file by same-filesystem rename. @public */
export interface GuestFileInstall {
  /** Selects a regular file installation step. */
  readonly kind: 'install-file';
  /** Absolute guest path beneath existing trusted directories. */
  readonly path: string;
  /** Exact contents, including arbitrary binary bytes. */
  readonly bytes: Uint8Array;
  /** Unix permission and special bits. Ownership is set first. */
  readonly mode: number;
  /** Numeric guest owner. */
  readonly uid: number;
  /** Numeric guest group. */
  readonly gid: number;
  /** Optional presence or byte comparison under the same serialization as publication. */
  readonly expected?:
    | {
        /** Require that the destination not exist. */
        readonly absent: true;
      }
    | {
        /** Require exact current destination bytes. */
        readonly bytes: Uint8Array;
      };
}

/** Exact numeric credentials for a synchronous guest command. @public */
export interface GuestRunIdentity {
  /** Numeric guest user ID. */
  readonly uid: number;
  /** Numeric primary guest group ID. */
  readonly gid: number;
  /** Entire supplementary group list to set in the guest. */
  readonly supplementaryGroups: readonly number[];
}

/** Run one noninteractive guest command. Template plans can also select their declared account. @public */
export interface GuestRunStep<
  Identity extends GuestRunIdentity | 'template-user' = GuestRunIdentity,
> {
  /** Selects a guest command step. */
  readonly kind: 'run';
  /** Literal executable and arguments. */
  readonly argv: readonly string[];
  /** Original input bytes. Omission supplies EOF. */
  readonly stdin?: Uint8Array;
  /** Maximum elapsed seconds for the command and its output drain; omitted means no limit. */
  readonly timeoutSeconds?: number;
  /**
   * Maximum combined buffered stdout and stderr bytes; omitted means no limit.
   * Host capture is bounded only when every run in the batch sets a limit
   * and the executor honours the capture bound.
   */
  readonly maxOutputBytes?: number;
  /**
   * Exact numeric guest credentials, including the entire supplementary group list.
   * Plans passed to `convergeTemplate` can also select `'template-user'` to use the template account.
   */
  readonly as: Identity;
  /** Absolute working directory resolved under the selected credentials. */
  readonly cwd: string;
  /**
   * Final environment overrides. Numeric identities start with the guest
   * supervisor's environment; the template account starts with its template
   * account environment.
   */
  readonly env?: Readonly<Record<string, string>>;
  /** Return buffered output with the outcome or deliver bytes to the caller's sink. */
  readonly output: 'buffered' | 'stream';
}

/** An explicit action on the guest system manager, outside any updater lock. @public */
export type GuestSystemdStep =
  | {
      /** Selects an action on the guest system manager. */
      readonly kind: 'systemd';
      /** Reload the manager's unit definitions. */
      readonly action: 'daemon-reload';
    }
  | {
      /** Selects an action on the guest system manager. */
      readonly kind: 'systemd';
      /** Requested operation on the named unit. */
      readonly action: 'enable' | 'disable' | 'start' | 'stop' | 'restart';
      /** One literal unit name, including its type suffix and any instance. */
      readonly unit: string;
    };

/** An ordered action or one file/run batch executed while holding a shared guest lock. @public */
export type GuestUpdateStep<
  Identity extends GuestRunIdentity | 'template-user' = GuestRunIdentity,
> =
  | GuestFileInstall
  | GuestRunStep<Identity>
  | GuestSystemdStep
  | {
      /** Selects a batch protected by a shared guest lock. */
      readonly kind: 'locked';
      /** Stable regular file whose inode remains in the guest after release. */
      readonly path: string;
      /** Maximum wait on contention. Zero attempts immediate acquisition. */
      readonly waitSeconds: number;
      /** Exact permissions if the lock file must be created. */
      readonly createMode: number;
      /** Synchronous children share the parent's lock scope. */
      readonly steps: readonly (GuestFileInstall | GuestRunStep<Identity>)[];
    };

/** Original output bytes tagged with their zero-based plan index path. @public */
export interface GuestOutput {
  /** Zero-based path identifying the originating plan step. */
  readonly step: readonly number[];
  /** Output stream that produced these bytes. */
  readonly channel: 'stdout' | 'stderr';
  /** Original output bytes. */
  readonly bytes: Uint8Array;
}

/** A preflight observation that prevented the updater from dispatching changes. @public */
export interface GuestUpdateBlocker {
  /** Category of observation that prevented dispatch. */
  readonly kind:
    | 'not-found'
    | 'wrong-type'
    | 'wrong-instance'
    | 'not-running'
    | 'uncertain-observation'
    | 'unsupported-capability';
  /** Explanation of the preflight refusal. */
  readonly reason: string;
}

/** Guest update input; the caller serializes lifecycle, config and outer updates. @public */
export interface GuestUpdateOptions<
  Identity extends GuestRunIdentity | 'template-user' = GuestRunIdentity,
> {
  /** Exact instance ID reported by inventory on the selected daemon and project. */
  readonly expectedInstanceId: string;
  /** Explicit steps in caller order. The plan is snapshotted before the first observation. */
  readonly steps: readonly GuestUpdateStep<Identity>[];
  /** Requests cancellation of observation. Guest effects may already have occurred. */
  readonly signal?: AbortSignal;
  /** Awaited byte sink required wherever a command selects streaming output. */
  readonly onOutput?: (chunk: GuestOutput) => void | Promise<void>;
}

/** An acknowledged, skipped or uncertain step, identified by its zero-based index path. @public */
export type GuestUpdateOutcome = {
  /** Whether buffered command output exceeded the caller's limit. */
  readonly outputTruncated?: true;
  /** Zero-based path identifying the plan step. */
  readonly step: readonly number[];
  /** Buffered run output and exit evidence, when received. */
  readonly result?: ExecResult;
  /** Untrusted provider output; it can contain submitted configuration. */
  readonly providerDiagnostic?: unknown;
} & (
  | {
      /** Acknowledged effect or completion of the step. */
      readonly status: 'changed' | 'already-satisfied' | 'completed';
    }
  | {
      /** The replacement is visible and a staging cleanup error stopped the plan. */
      readonly status: 'changed-with-cleanup-failure';
      /** Explanation of the cleanup failure. */
      readonly reason: string;
    }
  | {
      /** Failure, refusal, uncertainty, or an unattempted step. */
      readonly status: 'lock-busy' | 'precondition-failed' | 'failed' | 'indeterminate' | 'skipped';
      /** Explanation of the step outcome. */
      readonly reason: string;
      /** Original transport or sink failure, when available. */
      readonly cause?: unknown;
    }
);

/** Preflight refusal or the ordered execution evidence from an attempted plan. @public */
export type GuestUpdateResult =
  | {
      /** Preflight prevented dispatch. */
      readonly status: 'refused';
      /** Observations that prevented dispatch. */
      readonly blockers: readonly GuestUpdateBlocker[];
    }
  | {
      /** Overall evidence from the attempted plan. */
      readonly status: 'completed' | 'partial' | 'indeterminate';
      /** Ordered step outcomes observed during execution. */
      readonly steps: readonly GuestUpdateOutcome[];
      /** Client failures after a phase's acknowledgement, separate from guest step evidence. */
      readonly transportFailures?: readonly {
        /** Zero-based dispatched phase. */
        readonly phase: number;
        /** Description of the client-side failure. */
        readonly reason: string;
        /** Original failure, when available. */
        readonly cause?: unknown;
        /** Untrusted provider output; it can contain submitted configuration. */
        readonly providerDiagnostic?: unknown;
      }[];
    };

/** A snapshotted helper dispatch and metadata for interpreting its records. */
interface Phase {
  readonly wire: {
    readonly steps: readonly (ReturnType<typeof serialize> & { readonly replaceEnv?: true })[];
    readonly lock?: {
      readonly path: string;
      readonly createMode: number;
      readonly waitSeconds: number;
    };
  };
  readonly index: number;
  readonly locked: boolean;
  readonly streaming: boolean;
  readonly kinds: readonly ('install-file' | 'buffered' | 'stream' | 'systemd')[];
}

/** A validated plan bound to the driver's capability before any observation. */
interface PlannedGuestUpdate {
  readonly phases: readonly Phase[];
  readonly capability: NonNullable<ReturnType<typeof guestUpdateDriver>>;
  readonly name: string;
  readonly id: string;
  readonly signal: AbortSignal | undefined;
  readonly onOutput: GuestUpdateOptions['onOutput'];
}

/** A validated plan attached to the same remote for preflight and execution. */
interface GuestPlan extends PlannedGuestUpdate {
  readonly scope: GuestUpdateScope;
}

const supervisor = ['python3', '-I', '-c', guestUpdateSource];
const protocolVersion = 'container-pods-guest-update/1\n';

/** Reject paths whose traversal or comparison would depend on normalization. */
function absolutePath(value: string, allowRoot = false): boolean {
  return (
    literal(value) &&
    value.startsWith('/') &&
    ((allowRoot && value === '/') ||
      value
        .slice(1)
        .split('/')
        .every((part) => part && part !== '.' && part !== '..'))
  );
}

/** Require text that can survive transport to a guest OS string without substitution. */
function literal(value: unknown): value is string {
  return typeof value === 'string' && !/[\0\p{Cs}]/u.test(value);
}

/** Runtime shape checks preserve readonly element types at typed entry points. */
function array(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

/** Identify string-keyed inputs before inspecting fields from JavaScript callers. */
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !array(value);
}

/** Bound values to the corresponding Linux field; all-ones is a chown sentinel. */
function integer(value: unknown, max: number): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max;
}

/** Encode exactly one compare condition. */
function precondition(expected: unknown): object {
  if (record(expected)) {
    if (expected.absent === true && !('bytes' in expected)) return { absent: true };
    if (!('absent' in expected) && expected.bytes instanceof Uint8Array) {
      return { bytes: Buffer.from(expected.bytes).toString('base64') };
    }
  }
  throw new TypeError('Invalid guest file precondition');
}

// A literal unit name may contain systemd byte escapes and one concrete instance.
// A suffix prevents systemctl from inferring a unit type from caller input.
const unitName =
  /^(?:[A-Za-z0-9:_.-]|\\x[0-9a-fA-F]{2})+(?:@(?:[A-Za-z0-9:_.-]|\\x[0-9a-fA-F]{2})+)?\.(?:service|socket|device|mount|automount|swap|target|path|timer|slice|scope)$/;

/** Serialize action data once, before any asynchronous observation. */
function serialize(
  step: GuestFileInstall | GuestRunStep<GuestRunIdentity | 'template-user'> | GuestSystemdStep,
  lockPaths: ReadonlySet<string>,
  locked: boolean,
  allowTemplateUser: boolean,
) {
  const maxId = 0xffff_fffe;
  if (step.kind === 'systemd') {
    if (locked) throw new TypeError('Systemd actions require a separate guest update phase');
    if (step.action === 'daemon-reload') {
      if ('unit' in step) throw new TypeError('Guest daemon-reload does not take a unit');
      return { kind: step.kind, action: step.action };
    }
    if (
      !['enable', 'disable', 'start', 'stop', 'restart'].includes(step.action) ||
      !literal(step.unit) ||
      step.unit.length > 255 ||
      /\s/.test(step.unit) ||
      !unitName.test(step.unit)
    ) {
      throw new TypeError('Invalid named guest systemd action');
    }
    return { kind: step.kind, action: step.action, unit: step.unit };
  }
  if (step.kind === 'install-file') {
    const { path, bytes, uid, gid, mode, expected } = step;
    if (
      !absolutePath(path) ||
      lockPaths.has(path) ||
      !integer(mode, 0o7777) ||
      !integer(uid, maxId) ||
      !integer(gid, maxId) ||
      !(bytes instanceof Uint8Array)
    ) {
      throw new TypeError('Invalid guest file install');
    }
    return {
      kind: step.kind,
      path,
      uid,
      gid,
      mode,
      bytes: Buffer.from(bytes).toString('base64'),
      ...(expected === undefined ? {} : { expected: precondition(expected) }),
    };
  }
  if (!['run'].includes(step.kind)) throw new TypeError('Invalid guest update step');
  const { argv, as, cwd, env, output, stdin, timeoutSeconds, maxOutputBytes } = step;
  if (
    !array(argv) ||
    !argv[0] ||
    ![...argv].every(literal) ||
    !absolutePath(cwd, true) ||
    !(as === 'template-user'
      ? allowTemplateUser
      : record(as) &&
        integer(as.uid, maxId) &&
        integer(as.gid, maxId) &&
        array(as.supplementaryGroups) &&
        [...as.supplementaryGroups].every((id) => integer(id, maxId))) ||
    !['buffered', 'stream'].includes(output) ||
    (stdin !== undefined && !(stdin instanceof Uint8Array)) ||
    (timeoutSeconds !== undefined && (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0)) ||
    (maxOutputBytes !== undefined &&
      (output !== 'buffered' || !Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 0))
  ) {
    throw new TypeError('Invalid guest run step');
  }
  if (env !== undefined) validateEnvironment(env);
  return {
    kind: step.kind,
    argv: [...argv],
    cwd,
    as:
      as === 'template-user'
        ? as
        : { uid: as.uid, gid: as.gid, supplementaryGroups: [...as.supplementaryGroups] },
    ...(env === undefined ? {} : { env: Object.fromEntries(Object.entries(env)) }),
    ...(stdin === undefined ? {} : { stdin: Buffer.from(stdin).toString('base64') }),
    ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
    ...(maxOutputBytes === undefined ? {} : { maxOutputBytes }),
  };
}

/** Environment assignments must survive literal exec encoding. */
function validateEnvironment(env: Readonly<Record<string, string>>): void {
  if (
    !record(env) ||
    (Object.getPrototypeOf(env) !== null && Object.getPrototypeOf(env) !== Object.prototype) ||
    Object.entries(env).some(
      ([key, value]) => !literal(key) || key === '' || key.includes('=') || !literal(value),
    )
  )
    throw new TypeError('Invalid guest run environment');
}

/** A phase is the smallest unit the client can dispatch and the guest can execute independently. */
function phases(
  steps: readonly GuestUpdateStep<GuestRunIdentity | 'template-user'>[],
  allowTemplateUser: boolean,
): Phase[] {
  if (!array(steps) || ![...steps].every(record)) throw new TypeError('Invalid guest update plan');
  const plan = [...steps];
  const lockPaths = new Set(plan.flatMap((step) => (step.kind === 'locked' ? [step.path] : [])));
  return plan.map((step, index) => {
    const locked = step.kind === 'locked';
    if (
      locked &&
      (!absolutePath(step.path) ||
        !Number.isFinite(step.waitSeconds) ||
        step.waitSeconds < 0 ||
        step.waitSeconds > Number.MAX_SAFE_INTEGER ||
        !integer(step.createMode, 0o777) ||
        (step.createMode & 0o022) !== 0 ||
        !array(step.steps) ||
        step.steps.length === 0)
    ) {
      throw new TypeError('Invalid guest lock batch');
    }
    const actions = locked ? [...step.steps] : [step];
    const wire = actions.map((action) => {
      if (!record(action)) throw new TypeError('Invalid guest update step');
      return serialize(action, lockPaths, locked, allowTemplateUser);
    });
    const kinds = actions.map((action) => (action.kind === 'run' ? action.output : action.kind));
    return {
      index,
      locked,
      kinds,
      streaming: kinds.includes('stream'),
      wire: {
        steps: wire,
        ...(locked
          ? {
              lock: {
                path: step.path,
                createMode: step.createMode,
                waitSeconds: step.waitSeconds,
              },
            }
          : {}),
      },
    };
  });
}

/** Compare already validated inventory identity and running state. @internal */
export function guestIdentityBlocker(
  pod: PodInfo | undefined,
  id: string,
): GuestUpdateBlocker | undefined {
  if (!pod) return { kind: 'not-found', reason: 'Guest instance was not found' };
  if (!pod.instanceId)
    return { kind: 'uncertain-observation', reason: 'Guest instance ID is unavailable' };
  if (pod.instanceId !== id) return { kind: 'wrong-instance', reason: 'Guest instance ID differs' };
  // LXD reports Ready once a running container signals readiness.
  if (pod.status !== 'running' && pod.rawStatus !== 'Ready')
    return { kind: 'not-running', reason: 'Guest instance is not running' };
}

/** Keep executor diagnostics private while preserving exact wrong-type evidence. @internal */
export function guestObservationFailure(error: unknown): GuestUpdateBlocker {
  if (error instanceof LxdWrongInstanceTypeError)
    return { kind: 'wrong-type', reason: 'Guest instance is not a container' };
  return { kind: 'uncertain-observation', reason: 'Guest inventory could not be verified' };
}

/** Recheck the target before a mutating phase. @internal */
export async function observeGuest(
  scope: GuestUpdateScope,
  id: string,
  signal?: AbortSignal,
): Promise<GuestUpdateBlocker | undefined> {
  try {
    return guestIdentityBlocker(await scope.observe(signal), id);
  } catch (error) {
    return guestObservationFailure(error);
  }
}

/** Map supervisor-local paths onto the outer plan, including unstarted batch children. */
function stepPath(phase: Phase, local: number): readonly number[] {
  return phase.locked ? [phase.index, local] : [phase.index];
}

/** A phase is transport-complete only after a valid completion frame and successful exit. */
function phaseTransportFailure(
  phase: number,
  done: boolean,
  failed: boolean,
  termination: { exitCode: number | null; signal: string | null } | undefined,
  stderr: string,
  cause: unknown,
) {
  if (done && !failed && termination?.exitCode === 0 && termination.signal === null)
    return undefined;
  return {
    phase,
    reason: 'Guest phase completion was not confirmed',
    providerDiagnostic: {
      exitCode: termination?.exitCode ?? null,
      signal: termination?.signal ?? null,
      stderr,
    },
    ...(cause === undefined ? {} : { cause }),
  };
}

/** Preserve acknowledged results within a phase even when the client loses the remainder. */
async function dispatch(
  scope: GuestUpdateScope,
  phase: Phase,
  signal: AbortSignal | undefined,
  onOutput: GuestUpdateOptions['onOutput'],
): Promise<{
  readonly outcomes: readonly GuestUpdateOutcome[];
  readonly canContinue: boolean;
  readonly transportFailure?: {
    readonly phase: number;
    readonly reason: string;
    readonly cause?: unknown;
    readonly providerDiagnostic?: unknown;
  };
}> {
  const decoder = new GuestUpdateFrames();
  const outcomes: GuestUpdateOutcome[] = [];
  const chunks = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
  let outputBytes = 0;
  const transportStderr: Buffer[] = [];
  let diagnosticBytes = 0;
  const retainDiagnostic = (chunk: Uint8Array): void => {
    const retained = chunk.subarray(0, Math.max(0, 16_384 - diagnosticBytes));
    diagnosticBytes += retained.length;
    if (retained.length) transportStderr.push(Buffer.from(retained));
  };
  let failure: unknown;
  let termination: { exitCode: number | null; signal: string | null } | undefined;
  // Transport callbacks advance this state only after validating and delivering each record.
  const state = {
    cursor: 0,
    stopped: false,
    lockRefused: false,
    done: false,
    sinkRejected: false,
    transportFailed: false,
  };
  const read = async (bytes: Uint8Array): Promise<void> => {
    for (const frame of decoder.push(bytes)) {
      if (state.done) throw new Error('Unexpected guest update record after completion');
      if (frame.kind === 'done') {
        if (!state.stopped && state.cursor !== phase.kinds.length)
          throw new Error('Missing guest update records');
        state.done = true;
        continue;
      }
      if (state.stopped) throw new Error('Unexpected guest update record after failure');
      if (frame.kind === 'lock') {
        if (!phase.locked || state.cursor !== 0 || chunks.stdout.length || chunks.stderr.length) {
          throw new Error('Unexpected guest lock record');
        }
        outcomes.push({
          step: [phase.index],
          status: frame.status,
          reason: frame.status === 'lock-busy' ? 'Guest lock is busy' : 'Guest lock setup failed',
        });
        state.stopped = true;
        state.lockRefused = true;
        continue;
      }
      const kind = phase.kinds[state.cursor];
      if (!kind || frame.index !== state.cursor) throw new Error('Unexpected guest step index');
      const step = stepPath(phase, state.cursor);
      if ('bytes' in frame) {
        if (kind === 'stream' && onOutput) {
          try {
            await onOutput({ step, channel: frame.kind, bytes: frame.bytes });
          } catch (error) {
            state.sinkRejected = true;
            throw error;
          }
        } else if (kind === 'buffered') {
          outputBytes += frame.bytes.length;
          const action = phase.wire.steps[state.cursor];
          if (
            action?.kind === 'run' &&
            action.maxOutputBytes !== undefined &&
            outputBytes > action.maxOutputBytes
          )
            throw new Error('Guest exceeded buffered output limit');
          chunks[frame.kind].push(frame.bytes);
        } else {
          throw new Error('Unexpected guest output record');
        }
        continue;
      }
      const status = frame.status;
      const acknowledgedAction = phase.wire.steps[state.cursor];
      if (
        frame.outputTruncated &&
        (kind !== 'buffered' ||
          acknowledgedAction?.kind !== 'run' ||
          acknowledgedAction.maxOutputBytes === undefined ||
          outputBytes !== acknowledgedAction.maxOutputBytes)
      )
        throw new Error('Unexpected guest output truncation');
      const valid =
        kind === 'buffered' || kind === 'stream'
          ? status === 'failed' ||
            status === 'indeterminate' ||
            (status === 'completed' && frame.exit !== undefined)
          : frame.exit === undefined &&
            (kind === 'install-file'
              ? status !== 'completed'
              : status !== 'precondition-failed' && status !== 'changed-with-cleanup-failure');
      if (!valid) {
        throw new Error('Unexpected guest step acknowledgement');
      }
      if (status === 'indeterminate') {
        if (
          acknowledgedAction?.kind !== 'run' ||
          acknowledgedAction.timeoutSeconds === undefined ||
          frame.reason !== 'Guest step time limit expired'
        )
          throw new Error('Unexpected guest timeout acknowledgement');
        outcomes.push({ step, status, reason: 'Guest step time limit expired' });
        state.stopped = true;
        state.cursor += 1;
        continue;
      }
      const base = {
        step,
        ...(frame.outputTruncated ? { outputTruncated: true as const } : {}),
        ...(kind === 'buffered' && frame.exit ? { result: buffered(frame.exit, chunks) } : {}),
      };
      const failed =
        status === 'failed' ||
        status === 'precondition-failed' ||
        status === 'changed-with-cleanup-failure';
      outcomes.push(
        failed
          ? {
              ...base,
              status,
              reason: 'Guest step failed',
              ...(frame.reason === undefined && frame.exit === undefined
                ? {}
                : { providerDiagnostic: frame.reason ?? frame.exit }),
            }
          : { ...base, status },
      );
      state.stopped = failed;
      state.cursor += 1;
      outputBytes = 0;
    }
  };

  try {
    const limits = phase.wire.steps.filter((step) => step.kind === 'run');
    const bounded = limits.every((step) => step.maxOutputBytes !== undefined);
    const payloadBound = limits.reduce((total, step) => total + (step.maxOutputBytes ?? 0), 0);
    // Even one-byte output records fit within 64 transport bytes per payload
    // byte. Reserve a full maximum-sized frame per acknowledgement, plus
    // room for lock, completion, and retained transport diagnostics.
    const settings = {
      stdin: Buffer.from(JSON.stringify(phase.wire)),
      ...(!phase.streaming ? { maxStderrBytes: 16_384 } : {}),
      ...(!phase.streaming && bounded
        ? {
            maxCaptureBytes: Math.min(
              Number.MAX_SAFE_INTEGER,
              payloadBound * 64 + 65536 + phase.kinds.length * 32768,
            ),
          }
        : {}),
      ...(signal ? { signal } : {}),
    };
    if (phase.streaming) {
      const result = await dispatchMutation(() =>
        scope.execStream(supervisor, settings, async (channel, chunk) => {
          // Transport stderr is outside the supervisor protocol. Only framed
          // payload bytes are delivered to the caller's output sink.
          if (channel === 'stdout') await read(chunk);
          else retainDiagnostic(chunk);
        }),
      );
      termination = { exitCode: result.exitCode, signal: result.signal };
      if (result.exitCode !== 0 || result.signal !== null)
        throw providerError('Guest client failed', {
          ...termination,
          stderr: Buffer.concat(transportStderr).toString('utf8'),
        });
    } else {
      const result = await dispatchMutation(() => scope.exec(supervisor, settings));
      termination = { exitCode: result.exitCode, signal: result.signal };
      if (result.stderr) retainDiagnostic(Buffer.from(result.stderr, 'utf8'));
      await read(Buffer.from(result.stdout, 'utf8'));
      if (result.exitCode !== 0 || result.signal !== null)
        throw providerError('Guest client failed', {
          ...termination,
          stderr: Buffer.concat(transportStderr).toString('utf8'),
        });
    }
    decoder.finish();
  } catch (error) {
    // A transport or sink can fail after the supervisor has already acted.
    // Only complete, validated records establish which effects were confirmed.
    state.transportFailed = true;
    failure = error;
  }

  const { stopped, done, cursor } = state;
  const stderr = Buffer.concat(transportStderr).toString('utf8');
  const reason = state.sinkRejected
    ? 'Guest output sink rejected delivery'
    : signal?.aborted
      ? 'Guest update was cancelled after dispatch'
      : 'Guest update acknowledgement was lost';
  // A refusal acknowledges that the supervisor never entered the lock scope.
  if (phase.locked && !state.lockRefused && !done && (stopped || cursor === phase.kinds.length)) {
    outcomes.push({
      step: [phase.index],
      status: 'indeterminate',
      reason: 'Guest lock release was not acknowledged',
      ...(stderr ? { providerDiagnostic: stderr } : {}),
      ...(failure === undefined ? {} : { cause: failure }),
    });
  }
  for (let local = cursor; local < phase.kinds.length; local += 1) {
    outcomes.push(
      stopped
        ? {
            step: stepPath(phase, local),
            status: 'skipped',
            reason: 'Guest phase stopped on an earlier failure',
          }
        : {
            step: stepPath(phase, local),
            status: 'indeterminate',
            reason,
            ...(stderr ? { providerDiagnostic: stderr } : {}),
            ...(failure === undefined ? {} : { cause: failure }),
          },
    );
  }
  const transportFailure = phaseTransportFailure(
    phase.index,
    done,
    state.transportFailed,
    termination,
    stderr,
    failure,
  );
  return {
    outcomes,
    canContinue: done && !stopped && !state.transportFailed,
    ...(transportFailure ? { transportFailure } : {}),
  };
}

/** Accumulate only explicitly buffered payloads and expose their original bytes. */
function buffered(
  exit: Pick<ExecResult, 'exitCode' | 'signal'>,
  chunks: { stdout: Buffer[]; stderr: Buffer[] },
): ExecResult {
  const stdoutBytes = Buffer.concat(chunks.stdout.splice(0));
  const stderrBytes = Buffer.concat(chunks.stderr.splice(0));
  return {
    ...exit,
    stdoutBytes,
    stderrBytes,
    stdout: stdoutBytes.toString('utf8'),
    stderr: stderrBytes.toString('utf8'),
  };
}

/** Validate and snapshot the entire plan before capability or instance observations. @internal */
export function planGuestUpdate(
  driver: LxdDriver,
  name: string,
  options: GuestUpdateOptions<GuestRunIdentity | 'template-user'>,
  allowTemplateUser = false,
): PlannedGuestUpdate | GuestUpdateBlocker {
  checkGuestUpdateSupport(driver);
  validateInstanceName(name);
  const { expectedInstanceId: id, onOutput, signal } = options;
  if (!literal(id) || !id.trim()) throw new TypeError('Invalid expected guest instance ID');
  const plan = phases(options.steps, allowTemplateUser);
  signal?.throwIfAborted();
  const capability = guestUpdateDriver(driver);
  if (
    !capability ||
    (plan.some((phase) => phase.streaming) &&
      (!capability.canStream || typeof onOutput !== 'function'))
  ) {
    return {
      kind: 'unsupported-capability',
      reason:
        'Guest update requires a concrete LXD driver and streaming requires a transport and sink',
    };
  }
  return { phases: plan, capability, name, id, signal, onOutput };
}

/** Pin the selected remote after validation and before any guest observation. @internal */
export async function openGuestUpdate(
  plan: PlannedGuestUpdate,
): Promise<GuestPlan | GuestUpdateBlocker> {
  const { capability, name, signal } = plan;
  try {
    const scope = await capability.open(name, signal);
    signal?.throwIfAborted();
    return { ...plan, scope };
  } catch {
    signal?.throwIfAborted();
    return { kind: 'uncertain-observation', reason: 'Guest remote could not be verified' };
  }
}

/** Detect account selection across standalone and locked steps. @internal */
export function usesTemplateUser(plan: PlannedGuestUpdate): boolean {
  return plan.phases.some((phase) =>
    phase.wire.steps.some((step) => step.kind === 'run' && step.as === 'template-user'),
  );
}

/** Bind only template-selected runs, preserving snapshots and plan indexes. @internal */
export function bindTemplateUser(
  plan: GuestPlan,
  as: GuestRunIdentity,
  environment: Readonly<Record<string, string>>,
): GuestPlan {
  validateEnvironment(environment);
  const identity = { ...as, supplementaryGroups: [...as.supplementaryGroups] };
  return {
    ...plan,
    phases: plan.phases.map((phase) => ({
      ...phase,
      wire: {
        ...phase.wire,
        steps: phase.wire.steps.map((step) =>
          step.kind === 'run' && step.as === 'template-user'
            ? { ...step, as: identity, env: { ...environment, ...step.env }, replaceEnv: true }
            : step,
        ),
      },
    })),
  };
}

/** Probe the exact helper capabilities without dispatching a plan phase. @internal */
export async function probeGuestUpdate(plan: GuestPlan): Promise<GuestUpdateBlocker | undefined> {
  const { scope, signal, phases } = plan;
  if (phases.length === 0) return;
  try {
    const probe = await scope.exec(supervisor, {
      maxCaptureBytes: 16_384,
      maxStderrBytes: 16_384,
      stdin: JSON.stringify({
        probe: true,
        ...(phases.some((phase) => phase.kinds.includes('systemd')) ? { systemd: true } : {}),
      }),
      ...(signal ? { signal } : {}),
    });
    signal?.throwIfAborted();
    if (probe.exitCode !== 0 || probe.signal !== null || probe.stdout !== protocolVersion) {
      return {
        kind: 'unsupported-capability',
        reason: 'Guest supervisor prerequisites are unavailable',
      };
    }
  } catch {
    signal?.throwIfAborted();
    return {
      kind: 'uncertain-observation',
      reason: 'Guest supervisor prerequisites could not be verified',
    };
  }
}

/** Report undispatched actions, retaining the index path for each locked child. @internal */
export function skippedGuestUpdate(plan: GuestPlan, reason: string): GuestUpdateOutcome[] {
  return plan.phases.flatMap((phase) => skippedPhase(phase, reason));
}

/** A skipped phase has no acknowledgement for any of its actions. */
function skippedPhase(phase: Phase, reason: string): GuestUpdateOutcome[] {
  return phase.kinds.map((_, local) => ({
    step: stepPath(phase, local),
    status: 'skipped',
    reason,
  }));
}

/** Execute a preflighted plan and retain evidence across interruptions, including large batches. @internal */
export async function executeGuestUpdate(
  plan: GuestPlan,
  executionStarted = false,
): Promise<GuestUpdateResult> {
  const { id, signal, scope, onOutput, phases } = plan;
  const steps: GuestUpdateOutcome[] = [];
  const transportFailures: { phase: number; reason: string; cause?: unknown }[] = [];
  let skipReason: string | undefined;
  for (const phase of phases) {
    if (!skipReason) {
      const blocker = signal?.aborted ? undefined : await observeGuest(scope, id, signal);
      if (signal?.aborted) {
        if (!executionStarted && steps.length === 0) throw signal.reason;
        skipReason = 'Guest update was cancelled before dispatch';
      } else if (blocker) {
        if (!executionStarted && steps.length === 0)
          return { status: 'refused', blockers: [blocker] };
        skipReason = blocker.reason;
      }
    }
    if (skipReason) {
      for (const outcome of skippedPhase(phase, skipReason)) {
        steps.push(outcome);
      }
      continue;
    }
    const evidence = await dispatch(scope, phase, signal, onOutput);
    if (evidence.transportFailure) transportFailures.push(evidence.transportFailure);
    for (const outcome of evidence.outcomes) {
      steps.push(outcome);
    }
    if (!evidence.canContinue) skipReason = 'Guest update stopped at an earlier phase';
  }
  const status =
    transportFailures.length > 0 || steps.some((step) => step.status === 'indeterminate')
      ? 'indeterminate'
      : steps.some((step) => 'reason' in step)
        ? 'partial'
        : 'completed';
  return { status, steps, ...(transportFailures.length ? { transportFailures } : {}) };
}

/**
 * Apply ordered live updates, stopping at the first refusal, failure or uncertainty.
 * @throws LxdAmbientUnsupportedError In ambient CLI mode.
 * @public
 */
export const updateGuest = wrapMutation(
  'guest.update',
  async (
    _boundary,
    driver: LxdDriver,
    name: string,
    options: GuestUpdateOptions,
  ): Promise<GuestUpdateResult> => {
    const planned = planGuestUpdate(driver, name, options);
    if ('kind' in planned) return { status: 'refused', blockers: [planned] };
    const opened = await openGuestUpdate(planned);
    if ('kind' in opened) return { status: 'refused', blockers: [opened] };
    const plan = opened;
    const initial = await observeGuest(plan.scope, plan.id, plan.signal);
    plan.signal?.throwIfAborted();
    if (initial) return { status: 'refused', blockers: [initial] };
    const prerequisites = await probeGuestUpdate(plan);
    if (prerequisites) return { status: 'refused', blockers: [prerequisites] };
    return executeGuestUpdate(plan);
  },
  (error): error is LxdAmbientUnsupportedError => error instanceof LxdAmbientUnsupportedError,
);
