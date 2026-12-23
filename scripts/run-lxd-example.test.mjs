/** The packed consumer must typecheck without repository type resolution. */
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import process from 'node:process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strict as assert } from 'node:assert';

test('typechecks the example from an isolated packed installation', () => {
  execFileSync(process.execPath, ['scripts/run-lxd-example.mjs', '--typecheck-only'], {
    stdio: 'inherit',
  });
});

test('can retain its installed consumer for a second run', () => {
  const directory = mkdtempSync(join(tmpdir(), 'retained-consumer-'));
  try {
    execFileSync(process.execPath, ['scripts/run-lxd-example.mjs', '--typecheck-only'], {
      env: { ...process.env, EXAMPLE_CONSUMER_DIR: directory },
      stdio: 'inherit',
    });
    assert.equal(existsSync(join(directory, 'lxd.ts')), true);
    assert.equal(existsSync(join(directory, 'node_modules/container-pods/package.json')), true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('typechecks the bare example from an isolated packed installation', () => {
  execFileSync(process.execPath, ['scripts/run-lxd-example.mjs', '--bare', '--typecheck-only'], {
    stdio: 'inherit',
  });
});
