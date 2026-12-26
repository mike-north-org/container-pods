/** Bind the updater's preflight to the concrete driver's scoped transports. */
import type { ExecRequest, ExecResult, StreamingExec } from '../exec.js';
import type { PodInfo } from '../pod-driver.js';
import type { ParsedApplyRequest, ParsedApplyResult } from '../settings.js';
import type { parseExactInventory } from './inventory.js';

/** Observations and commands bound to one instance name, project, and remote. @internal */
export interface GuestUpdateScope {
  readonly observe: (signal?: AbortSignal) => Promise<PodInfo | undefined>;
  /** Provider config and portable identity from the same exact inventory row. */
  readonly observeWithConfig: (
    signal?: AbortSignal,
  ) => Promise<ReturnType<typeof parseExactInventory>>;
  /** Apply settings on the same named remote as the observations and commands. */
  readonly apply: (request: ParsedApplyRequest) => Promise<ParsedApplyResult>;
  readonly exec: (argv: readonly string[], settings: GuestExecInput) => Promise<ExecResult>;
  readonly execStream: (
    argv: readonly string[],
    settings: GuestExecInput,
    sink: Parameters<StreamingExec>[1],
  ) => Promise<Pick<ExecResult, 'exitCode' | 'signal'>>;
}

/** The supervisor's only per-dispatch input is its protocol body and cancellation signal. */
type GuestExecInput = Pick<ExecRequest, 'stdin' | 'signal' | 'maxCaptureBytes' | 'maxStderrBytes'>;

/** Resolve the remote once per operation, after validating the requested capabilities. */
interface GuestUpdateDriver {
  readonly open: (name: string, signal?: AbortSignal) => Promise<GuestUpdateScope>;
  readonly canStream: boolean;
}

// This capability stays out of the public driver shape. The association does
// not extend the lifetime of drivers created by applications.
const drivers = new WeakMap<object, GuestUpdateDriver>();
const refusals = new WeakMap<object, () => never>();

/** Record an adapter refusal that must surface before planning or opening a scope. */
export function registerGuestUpdateRefusal(driver: object, refuse: () => never): void {
  refusals.set(driver, refuse);
}

/** Surface a typed driver refusal without entering the scoped update workflow. */
export function checkGuestUpdateSupport(driver: object): void {
  refusals.get(driver)?.();
}

/** Associate the scoped observations with the driveable facade. @internal */
export function registerGuestUpdateDriver(driver: object, capability: GuestUpdateDriver): void {
  drivers.set(driver, capability);
}

/** Obtain preflight evidence from the same facade that will execute the plan. @internal */
export function guestUpdateDriver(driver: object): GuestUpdateDriver | undefined {
  return drivers.get(driver);
}
