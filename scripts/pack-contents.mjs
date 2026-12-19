/** Validate the public archive's required and forbidden material. */
export function validateContents(files) {
  for (const required of ['LICENSE', 'README.md']) {
    if (!files.includes(required)) throw new Error(`Missing ${required}`);
  }
  if (!files.some((file) => /^dist\/.+\.d\.ts$/.test(file))) {
    throw new Error('Missing dist declarations');
  }
  for (const file of files) {
    if (
      /(^|\/)(?:tests?|fixtures?|collector)(?:\/|$)/i.test(file) ||
      /(?:^|[./_-])(?:test|spec)\.[^/]+$/i.test(file) ||
      /\.(?:rs|tsbuildinfo)$/i.test(file)
    ) {
      throw new Error(`Forbidden archive entry: ${file}`);
    }
  }
}
