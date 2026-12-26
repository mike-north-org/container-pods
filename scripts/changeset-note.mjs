/** Identify note paths consumed by Changesets, including prerelease archives. */
export function isChangesetNote(file) {
  const match = /^\.changeset\/(?:pre\/)?([a-z0-9-]+)\.md$/.exec(file);
  return Boolean(match && match[1] !== 'readme');
}
