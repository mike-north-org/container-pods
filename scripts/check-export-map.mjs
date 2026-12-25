/** Compare the published resolution map with the reviewed contract. */
import { isDeepStrictEqual } from 'node:util';

export function checkExportMap(actual, expected) {
  if (!isDeepStrictEqual(actual, expected))
    throw new Error('Export map differs from etc/exports.api.json');
}
