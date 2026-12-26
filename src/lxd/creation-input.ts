/** Validate LXD creation inputs before dispatch or asynchronous authorization. */
import type { LxdCreateOptions } from '../lxd-driver.js';

/** Identify metadata keys: a nonempty user suffix without equals, NUL or unpaired surrogates. */
export function isMetadataKey(key: string): boolean {
  return (
    key.startsWith('user.') &&
    key.length > 5 &&
    !/[=\0]/u.test(key) &&
    !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(key)
  );
}

/** Detach configuration before any asynchronous fence can change the input. */
export function captureCreationConfig(
  options?: LxdCreateOptions,
): Record<string, string> | undefined {
  if (options?.config === undefined) return undefined;
  return captureMetadata(options.config);
}

/** Capture valid metadata without invoking accessors; the returned entries are immutable. */
export function captureMetadata(input: unknown): Record<string, string> {
  const config: Record<string, string> = Object.create(null) as Record<string, string>;
  if (typeof input !== 'object' || input === null || Array.isArray(input))
    throw new TypeError('Invalid LXD config');
  const proto: unknown = Object.getPrototypeOf(input);
  if (proto !== null && proto !== Object.prototype) throw new TypeError('Invalid LXD config');
  const keys = Reflect.ownKeys(input);
  if (keys.some((key) => typeof key !== 'string' || !isMetadataKey(key)))
    throw new TypeError('Invalid LXD config');
  for (const key of keys) {
    if (typeof key !== 'string') throw new TypeError('Invalid LXD config');
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (
      descriptor === undefined ||
      !('value' in descriptor) ||
      !descriptor.enumerable ||
      typeof descriptor.value !== 'string' ||
      descriptor.value === '' ||
      descriptor.value.includes('\0')
    )
      throw new TypeError('Invalid LXD config');
    // Unpaired surrogates cannot be represented as Unicode in YAML.
    const unpaired = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;
    if (unpaired.test(descriptor.value)) throw new TypeError('Invalid LXD config');
    config[key] = descriptor.value;
  }
  return Object.freeze(config);
}

/** Keep image operands literal and safe for client argv. */
export function validateImage(image: string): void {
  if (!image || image.startsWith('-') || /\p{Cc}/u.test(image)) {
    throw new TypeError('Invalid LXD image');
  }
}
