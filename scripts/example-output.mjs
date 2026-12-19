/** Validate the observed line protocol emitted by the LXD example. */
import process from 'node:process';
export function validateExampleOutput(output, example = 'lxd', platform = process.platform) {
  const lines = output.trimEnd().split('\n');
  const lxd = [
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
  const bare = [
    /^inspection=ok$/,
    /^running$/,
    /^nice=enforced$/,
    /^command=19$/,
    ...(platform === 'darwin' ? [/^background=1$/] : []),
    /^hello=hello from a bare pod$/,
    /^node-memory=[1-9]\d*$/,
    /^boot-id=[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/,
    /^pod-disk=\d+$/,
    /^stopped$/,
    /^removed$/,
  ];
  if (example !== 'lxd' && example !== 'bare') throw new Error('Unknown example');
  const expected = example === 'lxd' ? lxd : bare;
  if (
    lines.length !== expected.length ||
    expected.some((pattern, index) => !pattern.test(lines[index] ?? ''))
  ) {
    throw new Error(`Unexpected example output:\n${output}`);
  }
}
