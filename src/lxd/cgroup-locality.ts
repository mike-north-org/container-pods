/** Decide whether a node executor can interpret an LXD state PID locally. */

/** Clustered instances must be hosted by the server reached on the local socket. */
export function isLocalCgroupHost(
  localSocket: boolean,
  clustered: unknown,
  serverName: string | undefined,
  location: string | undefined,
): boolean {
  return (
    localSocket &&
    (clustered === false || (clustered === true && !!serverName && serverName === location))
  );
}
