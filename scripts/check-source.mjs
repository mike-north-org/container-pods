/** Ensure the build's source tree contains library code rather than test material. */
import { readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { validateSourcePaths } from './pack-policy.mjs';

const root = resolve(import.meta.dirname, '../src');
/** Examine directories as well as files so empty fixture directories are caught. */
function visit(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    validateSourcePaths([relative(root, path).split('\\').join('/')]);
    if (entry.isDirectory()) visit(path);
  }
}
visit(root);
