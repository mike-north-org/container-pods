/** Bind the updater's preflight to the concrete driver's scoped transports. */
import type { PodInfo } from '../pod-driver.js';

/** Exact inventory observation and streaming availability from a single client configuration. */
interface GuestUpdateDriver {
  readonly observe: (name: string, signal?: AbortSignal) => Promise<PodInfo | undefined>;
  readonly canStream: boolean;
}

// This capability stays out of the public driver shape. The association does
// not extend the lifetime of drivers created by applications.
const drivers = new WeakMap<object, GuestUpdateDriver>();

/** Associate the scoped observations with the driveable facade. @internal */
export function registerGuestUpdateDriver(driver: object, capability: GuestUpdateDriver): void {
  drivers.set(driver, capability);
}

/** Obtain preflight evidence from the same facade that will execute the plan. @internal */
export function guestUpdateDriver(driver: object): GuestUpdateDriver | undefined {
  return drivers.get(driver);
}
