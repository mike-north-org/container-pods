/** Source instrumentation must fail independently of transport classification.
 * @see https://docs.python.org/3/library/functions.html#compile
 */
import { execFileSync } from 'node:child_process';
import { readbackChange, readbackFaults } from '../support/docker-readback.js';
import { lifecycleSource } from '../../src/docker/lifecycle-source.js';
import { expect, it } from 'vitest';
import { checkedSource, inject } from '../support/docker-injection.js';

it('reports a literal backslash newline as a named compile failure', () => {
  expect(() =>
    checkedSource('python3', 'memory readback', 'x=1', (s) => 'y=2\\n' + s, '/unused'),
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
  ).toThrow(/locked create.*anchor/);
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
  const args = inject(request, 'abrupt exit', (source) =>
    source.replace('os._exit(1)', 'os._exit(0)'),
  );
  execFileSync(request.command, args);
});
