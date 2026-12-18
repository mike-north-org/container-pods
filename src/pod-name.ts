/** The name grammar shared by provider identifiers and bare directory slots. */

/** Accept a DNS label that cannot select a path, remote, or command option. */
export function isPodName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length <= 63 &&
    /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/.test(name)
  );
}
