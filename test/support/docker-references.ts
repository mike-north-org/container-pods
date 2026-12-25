/** Use the full local image ID (.Id), even when it is a manifest or index digest.
 * @see https://docs.docker.com/reference/api/engine/version/v1.47/#tag/Image/operation/ImageInspect
 */
const hex = 'f'.repeat(64);
/** Only the full local image ID (.Id) can authorize image lookup. */
export const imageId = 'sha256:' + hex;
/** Both stores must reject every name and partial or alternate digest before lookup. */
export const refusedImages = [
  '',
  'tool',
  'tool:dev',
  'docker.io/localhost/tool:dev',
  'localhost/tool:dev',
  'docker.io/acme.dev/tool:dev',
  'acme.dev/tool:dev',
  'localhost:5000/tool:dev',
  'tool@' + imageId,
  'tool:dev@' + imageId,
  'sha384:' + 'f'.repeat(96),
  'sha512:' + 'f'.repeat(128),
  hex,
  'sha256:abcd',
  imageId + 'f',
  imageId + '\n',
  'sha256:' + hex.toUpperCase(),
];
