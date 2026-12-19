/** Examples are intended to be copied and understood as single files. */
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it.each(['lxd', 'bare'])('keeps the %s example under 150 lines', (name) => {
  const source = readFileSync(new URL(`../../examples/${name}.ts`, import.meta.url), 'utf8');
  expect(source.trimEnd().split('\n').length).toBeLessThan(150);
});
