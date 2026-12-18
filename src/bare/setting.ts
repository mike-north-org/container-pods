/** Exact value domains for bare provider command prioritization. */

/**
 * Test a recognized setting's set value without probing or changing the host.
 * The caller resolves built-in and extension namespaces before using this check.
 */
export function supportsBareSetting(
  platform: 'macos' | 'linux',
  name: string,
  value: unknown,
): boolean {
  if (name === 'nice')
    return typeof value === 'number' && Number.isInteger(value) && value >= -20 && value <= 19;
  return platform === 'macos' && name === 'background' && typeof value === 'boolean';
}
