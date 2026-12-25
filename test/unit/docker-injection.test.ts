/** Source instrumentation must fail independently of transport classification.
 * @see https://docs.python.org/3/library/functions.html#compile
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { readbackChange, readbackFaults } from '../support/docker-readback.js';
import { lifecycleSource } from '../../src/docker/lifecycle-source.js';
import { expect, it } from 'vitest';
import { checkedSource, inject } from '../support/docker-injection.js';

it('reports a literal backslash newline as a named compile failure', () => {
  expect(() =>
    checkedSource(
      'python3',
      'memory readback',
      'x=1',
      (s) => s.replace('x=1', '__hit__(); y=2\\nx=1'),
      '/unused',
    ),
  ).toThrow(/memory readback.*compile/);
});
it('rejects a missing injection anchor', () => {
  expect(() =>
    checkedSource(
      'python3',
      'locked create',
      'x=1',
      (s) => s.replace('missing', 'fault'),
      '/unused',
    ),
  ).toThrow(/locked create.*missing.*exactly once/);
});

it.each(Object.entries(readbackFaults))(
  'compiles the actual %s readback fault before hosted execution',
  (name, statement) => {
    expect(
      checkedSource('python3', name, lifecycleSource, readbackChange(statement), '/unused'),
    ).toContain(statement + '\n        verify_template(item,body,plan)');
  },
);

it('records execution even if a helper exits without a receipt', () => {
  const request = { command: 'python3', args: ['-I', '-S', '-c', 'import os\nos._exit(1)'] };
  const dispatch = () =>
    inject(request, 'abrupt exit', (source) =>
      source.replace('os._exit(1)', '__hit__(); os._exit(0)'),
    );
  const args = dispatch();
  const repeated = dispatch();
  expect(repeated).not.toEqual(args);
  execFileSync(request.command, args);
  execFileSync(request.command, repeated);
});

it.each(['send(body + payload)', 'send(body+payload+payload)'])(
  'rejects a missed or ambiguous payload target despite a successful comment edit: %s',
  (line) => {
    expect(() =>
      checkedSource(
        'python3',
        'truncate start',
        '# setup\n' + line,
        (s) => s.replace('# setup', '# ready').replace('+payload', '+(__hit__() or payload[:-1])'),
        '/unused',
      ),
    ).toThrow(/truncate start.*payload.*exactly once/);
  },
);

it('does not mark a skipped fault after a successful setup edit', () => {
  const marker = join(mkdtempSync(join(tmpdir(), 'missed-')), 'hit');
  try {
    const program = checkedSource(
      'python3',
      'conditional',
      'x=0\nif x: pass',
      (s) => s.replace('x=0', 'x=False').replace('pass', '__hit__(); raise ValueError()'),
      marker,
    );
    execFileSync('python3', ['-c', program]);
    expect(existsSync(marker)).toBe(false);
  } finally {
    rmSync(dirname(marker), { recursive: true, force: true });
  }
});
