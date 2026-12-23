/** Classification of caught errors must remain centralized. */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('restricts MutationError construction to the classification helper', () => {
  const visit = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      return entry.isDirectory() ? visit(path) : path.endsWith('.ts') ? [path] : [];
    });
  const permitted = new Set(['src/invocation-boundary.ts']);
  for (const path of visit('src')) {
    if (!permitted.has(path))
      expect(readFileSync(path, 'utf8'), path).not.toMatch(/\bnew\s+MutationError\s*\(/);
  }
});
