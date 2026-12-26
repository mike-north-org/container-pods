/** Validate LXD command operands while keeping instance and device naming rules distinct. */
import { isPodName } from '../pod-name.js';

/**
 * Validate an LXD instance name before it reaches a command or API path.
 * Existing names cannot select a remote, path, filter, or command-line option.
 */
export function validateInstanceName(name: string): void {
  // HTTP clients resolve dot segments, so `.` and `..` would address another API resource.
  if (
    typeof name !== 'string' ||
    !name ||
    name === '.' ||
    name === '..' ||
    name.startsWith('-') ||
    /[/:=\s\p{Cc}]/u.test(name)
  )
    throw new TypeError('Invalid LXD instance name');
}

/** Enforce the library's stricter naming rule when creating an instance. */
export function validateNewInstanceName(name: string): void {
  // LXD reserves names that parse as unsigned 64-bit decimal integers.
  if (!isPodName(name) || (/^[0-9]+$/.test(name) && BigInt(name) <= 18446744073709551615n)) {
    throw new TypeError('Invalid LXD instance name');
  }
}

/** Device keys use the same safe operand grammar without the instance-only numeric reservation. */
export function validateDeviceName(name: string): void {
  if (!isPodName(name)) throw new TypeError('Invalid LXD device name');
}
