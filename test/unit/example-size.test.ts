/** Examples are intended to be copied and understood as single files. */
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('keeps the LXD example under 150 lines', () => {
  const source = readFileSync(new URL('../../examples/lxd.ts', import.meta.url), 'utf8');
  expect(source.trimEnd().split('\n').length).toBeLessThan(150);
});
