/**
 * Validate an LXD instance name before it reaches a command or API path.
 * Instance names are DNS labels; in particular they cannot select a remote
 * or be interpreted as command-line options.
 */
export function validateInstanceName(name: string): void {
  if (name.length > 63 || !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/.test(name)) {
    throw new TypeError('Invalid LXD instance name');
  }
}
