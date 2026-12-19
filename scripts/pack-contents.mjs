/** Validate the public archive's required and forbidden material. */
export function validateContents(files) {
  for (const required of ['package.json', 'LICENSE', 'README.md']) {
    if (!files.includes(required)) throw new Error(`Missing ${required}`);
  }
  if (!files.some((file) => /^dist\/.+\.d\.ts$/.test(file))) {
    throw new Error('Missing dist declarations');
  }
  for (const file of files) {
    if (
      (!['package.json', 'LICENSE', 'README.md'].includes(file) &&
        !/^dist\/(?:[\w.-]+\/)*[\w.-]+\.(?:js|d\.ts)$/.test(file)) ||
      /(^|\/)(?:__)?(?:tests?|fixtures?|specs?)(?:__)?(?:\/|[._-])/i.test(file) ||
      /[._-](?:test|spec)\./i.test(file)
    ) {
      throw new Error(`Forbidden archive entry: ${file}`);
    }
  }
}
