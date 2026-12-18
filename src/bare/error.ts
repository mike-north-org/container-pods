/** Failures specific to bare provider admission and unsupported operations. */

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
