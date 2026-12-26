/** Cooperating bootstrap invocations must share one host-local lock scope. */
import { expect, it } from 'vitest';
import { lockedBootstrapRequest } from '../../src/lxd/bootstrap-lock.js';

it('wraps the complete host helper in one exclusive lock and keeps data on stdin', () => {
  const signal = new AbortController().signal;
  const request = lockedBootstrapRequest(
    ['-e', 'worker', 'chunk1', 'chunk2'],
    'private input',
    signal,
  );
  expect(request.command).toBe('flock');
  expect(request.args).toEqual([
    '--exclusive',
    '--close',
    '/run/container-pods-lxd-bootstrap.lock',
    'node',
    '-e',
    'worker',
    'chunk1',
    'chunk2',
  ]);
  expect(request.stdin).toBe('private input');
  expect(request.args?.join(' ')).not.toContain('private input');
  expect(request.signal).toBe(signal);
});

it('passes a zero lock wait and dedicated conflict status to flock', () => {
  expect(lockedBootstrapRequest(['-e', 'worker'], '', undefined, 0).args).toEqual([
    '--exclusive',
    '--close',
    '--wait',
    '0',
    '--conflict-exit-code',
    '75',
    '/run/container-pods-lxd-bootstrap.lock',
    'node',
    '-e',
    'worker',
  ]);
});

it('snapshots byte input so a caller cannot change the pending request', () => {
  const bytes = new Uint8Array([1, 2]);
  const request = lockedBootstrapRequest(['-e', 'worker'], bytes);
  bytes[0] = 3;
  expect(request.stdin).toEqual(new Uint8Array([1, 2]));
});
