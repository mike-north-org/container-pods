/** Failures specific to bare provider admission and unsupported operations. */
import type { ExecResult } from '../exec.js';

/** A workspace could not be restored after a removal observation. @public */
export class BareQuarantineError extends Error {
  /** Node path retaining the quarantined workspace. */
  readonly path: string;
  /** Identify the workspace retained for recovery. */
  constructor(path: string) {
    super(`Bare workspace restoration requires attention: ${path}`);
    this.name = 'BareQuarantineError';
    this.path = path;
  }
}

/** Removal could not establish that the bare workspace has no attributable processes. @public */
export class BareDrainRefusedError extends Error {
  /** Whether live processes were observed or observation was unavailable. */
  readonly reason: 'live' | 'unknown';
  /** Explanation supplied by the node when observation is incomplete. */
  readonly detail: string | undefined;

  /** Preserve the drain observation and any diagnostic detail. */
  constructor(reason: 'live' | 'unknown', detail?: string) {
    super('Bare pod removal requires a drained workspace');
    this.name = 'BareDrainRefusedError';
    this.reason = reason;
    this.detail = detail;
  }
}

/** The executor did not preserve bytes needed to separate guest output from admission control. @public */
export class BareExecutorError extends Error {
  /** Text received from the executor, including any admission trailer. */
  readonly stdout: string;
  /** Text received from the executor, including any admission trailer. */
  readonly stderr: string;

  /** Preserve the executor output that could not be interpreted safely. */
  constructor(result: ExecResult) {
    super('Bare executor does not capture bytes');
    this.name = 'BareExecutorError';
    this.stdout = result.stdout;
    this.stderr = result.stderr;
  }
}

/** The selected interpreter is older than the node protocol's minimum Python version. @public */
export class BarePythonVersionError extends Error {
  /** Untrusted interpreter output, which may contain any provider-supplied value. */
  readonly providerDiagnostic: string;
  /** Absolute interpreter path on the node. */
  readonly path: string;
  /** Interpreter version reported by the node. */
  readonly version: string;

  /** Identify the interpreter and its reported version. */
  constructor(path: string, version: string) {
    super(`Bare node requires Python 3.12 or later at ${path}`);
    this.name = 'BarePythonVersionError';
    this.providerDiagnostic = version;
    this.path = path;
    this.version = version;
  }
}

/** The pod lock is occupied, its ownership failed verification, or a node reply was lost. @public */
export class BareLockError extends Error {
  /** Node-side lock. Only clear it after confirming its holder is gone. */
  readonly path: string;

  /** Identify the lock and retain the underlying cause when available. */
  constructor(path: string, options?: ErrorOptions) {
    super(`Bare pod lock ownership requires confirmation: ${path}`, options);
    this.name = 'BareLockError';
    this.path = path;
  }
}

/** The stage journal could not authorize recovery of the recorded entry. @public */
export class BareJournalError extends Error {
  /** Node-side journal retained for inspection. */
  readonly path: string;

  /** Identify the journal requiring inspection. */
  constructor(path: string) {
    super(`Could not verify bare stage journal: ${path}`);
    this.name = 'BareJournalError';
    this.path = path;
  }
}

/**
 * The node could not attribute a termination to the guest. If the child died
 * by signal after recording an exec attempt, output is the evidence that a
 * guest actually started. With silent output the signal could have arrived
 * before or after exec, so the outcome remains indeterminate.
 * @public
 */
export class BareAdmissionError extends Error {
  /** Pod whose command outcome is indeterminate. */
  readonly pod: string;
  /** Received stdout, decoded as UTF-8. */
  readonly stdout: string;
  /** Received stderr, decoded as UTF-8, with any complete admission trailer removed. */
  readonly stderr: string;
  /** Received stdout when the executor provided the original bytes. */
  readonly stdoutBytes: Uint8Array | undefined;
  /** Received stderr when the executor provided the original bytes, excluding the trailer. */
  readonly stderrBytes: Uint8Array | undefined;

  /** Preserve the pod identity and available command evidence. */
  constructor(
    pod: string,
    options?: ErrorOptions &
      Partial<Pick<ExecResult, 'stdout' | 'stderr' | 'stdoutBytes' | 'stderrBytes'>>,
  ) {
    super(`Bare guest admission is indeterminate: ${pod}`, options);
    this.name = 'BareAdmissionError';
    this.pod = pod;
    this.stdout = options?.stdout ?? '';
    this.stderr = options?.stderr ?? '';
    this.stdoutBytes = options?.stdoutBytes;
    this.stderrBytes = options?.stderrBytes;
  }
}

/** A stored command setting could not be applied exactly before execution. @public */
export class BareSettingError extends Error {
  /** Setting whose application prevented the command from starting. */
  readonly setting: string;

  /** Identify the setting and retain its underlying failure. */
  constructor(setting: string, options?: ErrorOptions) {
    super(`Could not apply setting: ${setting}`, options);
    this.name = 'BareSettingError';
    this.setting = setting;
  }
}

/** An operation has no implementation on a bare provider. @public */
export class BareUnsupportedError extends Error {
  /** Operation that the provider cannot perform. */
  readonly operation: string;

  /** Identify the unsupported operation. */
  constructor(operation: string) {
    super(`Unsupported operation: ${operation}`);
    this.name = 'BareUnsupportedError';
    this.operation = operation;
  }
}

/** Import storage selects a different directory from the configured bare root. @public */
export class BareStorageError extends Error {
  /** Report the incompatible import storage selection. */
  constructor() {
    super('Bare import storage must equal the configured root');
    this.name = 'BareStorageError';
  }
}
