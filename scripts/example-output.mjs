/** Validate the observed line protocol emitted by the LXD example. */
import process from 'node:process';
export function validateExampleOutput(
  output,
  example = 'lxd',
  platform = process.platform,
  expectedFingerprint,
) {
  const lines = output.trimEnd().split('\n');
  const lxd = [
    /^base-image=[a-f0-9]{64}$/,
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
  const bareTemplate = [
    /^create=ok$/,
    /^apply=ok$/,
    /^start=ok$/,
    /^user=ok$/,
    /^onCreateCommand=0 hello from the folder$/,
    /^postCreateCommand=0 hello from a template$/,
    /^removed$/,
  ];
  const expected = { lxd, bare, 'bare-template': bareTemplate }[example];
  if (!expected) throw new Error('Unknown example');
  if (
    example === 'lxd' &&
    expectedFingerprint !== undefined &&
    (!/^[a-f0-9]{64}$/.test(expectedFingerprint) ||
      lines[0] !== `base-image=${expectedFingerprint}`)
  )
    throw new Error('Unexpected base image');
  if (
    lines.length !== expected.length ||
    expected.some((pattern, index) => !pattern.test(lines[index] ?? ''))
  ) {
    throw new Error(`Unexpected example output:\n${output}`);
  }
}
