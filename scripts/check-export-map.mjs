/** Compare the published resolution map with the reviewed contract. */
export function checkExportMap(actual, expected) {
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    throw new Error('Export map differs from etc/exports.api.json');
}
