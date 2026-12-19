/** Identify an LXD payload root only from a process's observed cgroup membership. */

/** Reject ambiguous or foreign memberships rather than constructing a guessed path. */
export function payloadCgroup(
  membership: string,
  project: string,
  name: string,
): string | undefined {
  if (!/^\/(?:[A-Za-z0-9_:@.-]+\/)*[A-Za-z0-9_:@.-]+$/.test(membership)) return undefined;
  const parts = membership.slice(1).split('/');
  if (parts.some((part) => part === '.' || part === '..')) return undefined;
  const identity = project === 'default' ? name : `${project}_${name}`;
  const expected = `lxc.payload.${identity}`;
  const indexes = parts.flatMap((part, index) =>
    part === expected ||
    (part.startsWith(`${expected}-`) && /^[1-9][0-9]*$/.test(part.slice(expected.length + 1)))
      ? [index]
      : [],
  );
  if (indexes.length !== 1) return undefined;
  if (parts.length - (indexes[0] ?? 0) - 1 > 1) return undefined;
  return `/${parts.slice(0, (indexes[0] ?? 0) + 1).join('/')}`;
}
