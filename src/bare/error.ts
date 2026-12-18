/** Failures specific to bare provider admission and unsupported operations. */

/** The selected interpreter is older than the node protocol's minimum Python version. */
export class BarePythonVersionError extends Error {
  /** Absolute interpreter path on the node. */
  readonly path: string;
  /** Interpreter version reported by the node. */
  readonly version: string;

  constructor(path: string, version: string) {
    super(`Bare node requires Python 3.12 or later at ${path}; found ${version}`);
    this.name = 'BarePythonVersionError';
    this.path = path;
    this.version = version;
  }
}

/** The pod lock is occupied, its ownership failed verification, or a node reply was lost. */
export class BareLockError extends Error {
  /** Node-side lock. Only clear it after confirming its holder is gone. */
  readonly path: string;

  constructor(path: string, options?: ErrorOptions) {
    super(`Bare pod lock ownership requires confirmation: ${path}`, options);
    this.name = 'BareLockError';
    this.path = path;
  }
}

/** The stage journal could not authorize recovery of the recorded entry. */
export class BareJournalError extends Error {
  /** Node-side journal retained for inspection. */
  readonly path: string;

  constructor(path: string) {
    super(`Could not verify bare stage journal: ${path}`);
    this.name = 'BareJournalError';
    this.path = path;
  }
}

/** The node could not determine whether a guest crossed the exec boundary. */
export class BareAdmissionError extends Error {
  /** Pod whose guest launch is indeterminate. */
  readonly pod: string;

  constructor(pod: string, options?: ErrorOptions) {
    super(`Bare guest admission is indeterminate: ${pod}`, options);
    this.name = 'BareAdmissionError';
    this.pod = pod;
  }
}

/** A stored command setting could not be applied exactly before execution. */
export class BareSettingError extends Error {
  /** Setting whose application prevented the command from starting. */
  readonly setting: string;

  constructor(setting: string, options?: ErrorOptions) {
    super(`Could not apply setting: ${setting}`, options);
    this.name = 'BareSettingError';
    this.setting = setting;
  }
}

/** An operation has no implementation on a bare provider. */
export class BareUnsupportedError extends Error {
  /** Operation that the provider cannot perform. */
  readonly operation: string;

  constructor(operation: string) {
    super(`Unsupported operation: ${operation}`);
    this.name = 'BareUnsupportedError';
    this.operation = operation;
  }
}

/** Import storage selects a different directory from the configured bare root. */
export class BareStorageError extends Error {
  constructor() {
    super('Bare import storage must equal the configured root');
    this.name = 'BareStorageError';
  }
}
