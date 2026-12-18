/** Identify releases whose instance update lock covers the ETag check. */
export function supportsConditionalInstanceWrites(version: string): boolean {
  // The lock first shipped in 5.18 and was backported to 5.0.3:
  // https://github.com/canonical/lxd/commit/c65cf36ae295a667e1d35c6079ed3be2dc11d674
  // https://github.com/canonical/lxd/commit/fa575ec47a1056df5e5761ae5257f4fac689445a
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?$/.exec(version);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3] ?? 0);
  return major > 5 || (major === 5 && (minor >= 18 || (minor === 0 && patch >= 3)));
}
