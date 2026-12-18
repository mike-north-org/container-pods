/**
 * Validate an LXD instance name before it reaches a command or API path.
 * Instance names are DNS labels; in particular they cannot select a remote
 * or be interpreted as command-line options.
 */
export function validateInstanceName(name: string): void {
  if (!isPodName(name)) {
    throw new TypeError('Invalid LXD instance name');
  }
}
/** LXD instance names must be safe in command operands and API paths. */
import { isPodName } from '../pod-name.js';
