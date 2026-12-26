/** Validate LXD creation inputs before dispatch or asynchronous authorization. */
import type { LxdCreateOptions } from '../lxd-driver.js';

/** Identify configuration keys reserved for caller metadata. */
export function isMetadataKey(key: string): boolean {
  return key.startsWith('user.');
}

/** Detach configuration before any asynchronous fence can change the input. */
export function captureCreationConfig(
  options?: LxdCreateOptions,
): Record<string, string> | undefined {
  if (options?.config === undefined) return undefined;
  const config: Record<string, string> = Object.create(null) as Record<string, string>;
  const input: unknown = options.config;
  if (typeof input !== 'object' || input === null || Array.isArray(input))
    throw new TypeError('Invalid LXD config');
  const proto: unknown = Object.getPrototypeOf(input);
  if (proto !== null && proto !== Object.prototype) throw new TypeError('Invalid LXD config');
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(input))) {
    if (
      !('value' in descriptor) ||
      typeof descriptor.value !== 'string' ||
      descriptor.value === '' ||
      descriptor.value.includes('\0') ||
      key.includes('\0') ||
      !isMetadataKey(key)
    )
      throw new TypeError('Invalid LXD config');
    // Unpaired surrogates cannot be represented as Unicode in YAML.
    const unpaired = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;
    if (unpaired.test(descriptor.value) || unpaired.test(key))
      throw new TypeError('Invalid LXD config');
    config[key] = descriptor.value;
  }
  return config;
}

/** Keep image operands literal and safe for client argv. */
export function validateImage(image: string): void {
  if (!image || image.startsWith('-') || /\p{Cc}/u.test(image)) {
    throw new TypeError('Invalid LXD image');
  }
}
