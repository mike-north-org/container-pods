/**
 * Resolve the daemon and project from the executor's ordinary lxc configuration
 * on each call. The caller must trust that configuration and its client binary.
 * Supported operations submit at most one lxc invocation; successive calls may
 * therefore address different daemons or projects.
 */
export interface AmbientLxdConnection {
  readonly kind: 'ambient-cli';
  /** Ambient selection delegates both the remote and its endpoint to the client. */
  readonly remote?: never;
  readonly endpoint?: never;
}
