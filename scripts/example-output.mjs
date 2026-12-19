/** Validate the observed line protocol emitted by the LXD example. */
export function validateExampleOutput(output) {
  const lines = output.trimEnd().split('\n');
  const expected = [
    /^running$/,
    /^memory=enforced$/,
    /^cpu=enforced$/,
    /^memory\.max=268435456$/,
    /^cpu\.weight=500$/,
    /^node-memory=[1-9]\d*$/,
    /^pod-memory=[1-9]\d*$/,
    /^pod-cpu=\d+$/,
    /^stopped$/,
    /^removed$/,
  ];
  if (
    lines.length !== expected.length ||
    expected.some((pattern, index) => !pattern.test(lines[index] ?? ''))
  ) {
    throw new Error(`Unexpected example output:\n${output}`);
  }
}
