/** The LXD metadata contract accompanies the generated declaration report. */
export const lxdApiContract =
  'LXD metadata keys start with user. followed by at least one character, with no equals sign, NUL or unpaired surrogates. Use apply for resource settings and setEnvironment for guest environment variables.';

/** Add the contract to an API Extractor report. */
export function annotateLxdReport(report) {
  const marker = '```ts\n';
  if (!report.includes(marker)) throw new Error('API report has no declaration block');
  return report.replace(marker, `${marker}\n// ${lxdApiContract}\n`);
}
