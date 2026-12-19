/** Decode snapd inventory without treating command failure as absence. */

/** Tracking identity of the installed LXD snap. */
export interface InstalledLxdSnap {
  readonly channel: string;
  readonly revision: string;
}

/** Read exact snapd tracking data without the CLI table's abbreviated channels. */
export function parseSnapdInventory(output: string): InstalledLxdSnap | undefined {
  let value: unknown;
  try {
    value = JSON.parse(output);
  } catch {
    throw new TypeError('Invalid snapd response');
  }
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    !('type' in value) ||
    value.type !== 'sync' ||
    !('status-code' in value) ||
    value['status-code'] !== 200 ||
    !('result' in value) ||
    !Array.isArray(value.result)
  )
    throw new TypeError('Invalid snapd response');
  let found: InstalledLxdSnap | undefined;
  for (const entry of value.result as unknown[]) {
    if (
      typeof entry !== 'object' ||
      entry === null ||
      Array.isArray(entry) ||
      !('name' in entry) ||
      typeof entry.name !== 'string' ||
      !entry.name
    )
      throw new TypeError('Invalid snapd entry');
    if (entry.name !== 'lxd') continue;
    if (
      found ||
      !('revision' in entry) ||
      !('tracking-channel' in entry) ||
      typeof entry['tracking-channel'] !== 'string' ||
      !entry['tracking-channel']
    )
      throw new TypeError('Invalid LXD snap entry');
    const revision: unknown = entry.revision;
    if (!(
      (typeof revision === 'string' && /^[1-9]\d*$/.test(revision)) ||
      (typeof revision === 'number' && Number.isSafeInteger(revision) && revision > 0)
    ))
      throw new TypeError('Invalid LXD snap revision');
    found = { channel: entry['tracking-channel'], revision: String(revision) };
  }
  return found;
}
