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

/** The node lock remained occupied past the contention window. */
export class BareLockError extends Error {
  /** Node-side lock. Only clear it after confirming its holder is gone. */
  readonly path: string;

  constructor(path: string) {
    super(`Bare pod lock is occupied: ${path}`);
    this.name = 'BareLockError';
    this.path = path;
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
