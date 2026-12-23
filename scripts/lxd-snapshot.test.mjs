/** Exercise the CI inventory snapshot against failed and empty fake producers. */
import { strict as assert } from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { URL } from 'node:url';
import process from 'node:process';
import { test } from 'node:test';

test('rejects failed inventories and missing known entries', () => {
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const step =
    workflow.split('      - name: Run packed LXD example\n')[1]?.split('      - name:')[0] ?? '';
  assert.match(step, /shell: bash/);
  assert.match(step, /set -o pipefail/);
  const lines = step.split('\n').map((line) => line.replace(/^ {10}/, ''));
  const first = lines.indexOf('snapshot() {');
  const last = lines.indexOf('}', first);
  assert.ok(first >= 0 && last > first);
  const snapshot = lines.slice(first, last + 1).join('\n');
  const root = mkdtempSync(join(tmpdir(), 'snapshot-test-'));
  try {
    const lxc = join(root, 'lxc');
    writeFileSync(
      lxc,
      '#!/bin/sh\ncase "$FAIL:$1" in producer:list) exit 4;; empty:list) exit 0;; esac\ncase "$1" in image) [ "$FAIL" = alias ] && printf "[]\\n" || printf \'[{"aliases":[{"name":"known"}]}]\\n\';; profile) [ "$FAIL" = profile ] && printf "[]\\n" || printf \'[{"name":"default"}]\\n\';; *) printf "[]\\n";; esac\n',
    );
    chmodSync(lxc, 0o755);
    const env = {
      ...process.env,
      PATH: `${root}:${process.env.PATH ?? ''}`,
      RUNNER_TEMP: root,
      LXD_EXAMPLE_IMAGE: 'known',
      LXD_EXAMPLE_POOL: 'pool',
    };
    execFileSync('/bin/bash', ['-eo', 'pipefail', '-c', `${snapshot}\nsnapshot baseline`], { env });
    for (const failure of ['producer', 'empty', 'alias', 'profile']) {
      const result = spawnSync(
        '/bin/bash',
        ['-eo', 'pipefail', '-c', `${snapshot}\nsnapshot fault`],
        { env: { ...env, FAIL: failure }, encoding: 'utf8' },
      );
      assert.notEqual(result.status, 0, failure);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
