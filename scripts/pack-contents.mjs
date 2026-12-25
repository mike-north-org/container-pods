/** Validate the public archive's required and forbidden material. */
export function validateContents(files, expected) {
  const allowed = new Set([
    'examples/docker.mjs',
    'examples/docker/devcontainer.json',
    'package.json',
    'LICENSE',
    'README.md',
    'dist/lxd/bootstrap-worker.cjs',
    ...expected,
  ]);
  for (const required of allowed) {
    if (!files.includes(required)) throw new Error(`Missing ${required}`);
  }
  if (!expected.some((file) => /^dist\/.+\.d\.ts$/.test(file))) {
    throw new Error('Missing dist declarations');
  }
  for (const file of files) {
    if (!allowed.has(file)) {
      throw new Error(`Forbidden archive entry: ${file}`);
    }
  }
}
