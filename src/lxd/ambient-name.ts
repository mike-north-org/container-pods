/** Build an exact CLI inventory filter from a literal instance name. */
export function ambientExactNamePattern(name: string): string {
  return `^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`;
}
