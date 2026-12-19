/** The packed consumer must typecheck without repository type resolution. */
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import process from 'node:process';

test('typechecks the example from an isolated packed installation', () => {
  execFileSync(process.execPath, ['scripts/run-lxd-example.mjs', '--typecheck-only'], {
    stdio: 'inherit',
  });
});
