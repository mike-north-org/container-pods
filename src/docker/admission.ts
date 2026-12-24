/** Evidence of process admission only. No guest output or completion claims. */
import { types } from 'node:util';
import { isPodName } from '../pod-name.js';
import { PodReplacedError } from '../pod-driver.js';
import { DockerMutationError } from './mutation.js';
import { bindScope, DockerUnsupportedError, requireAuthority, type Scope } from './scope.js';
import { dispatch, DockerTransportError, option } from './transport.js';

function fullId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}
function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
/** Copy only literal own arguments before calling the authority callback. */
function snapshot(argv: readonly string[]) {
  if (!Array.isArray(argv) || types.isProxy(argv) || !argv.length || argv.length > 4194304)
    throw TypeError('Invalid Docker exec command');
  return Array.from({ length: argv.length }, (_, i) => {
    const arg = option(argv, String(i));
    if (typeof arg !== 'string' || (!i && !arg) || arg.includes('\0') || /\p{Cs}/u.test(arg))
      throw TypeError('Invalid Docker exec argument');
    return arg;
  });
}
/**
 * Bind one attached, noninteractive command to an expected publication.
 * A positive receipt describes the process observed under lock. The attachment
 * drains after lock release, and the caller deadline still bounds that wait.
 * Callers keep the socket, directory and daemon stable, serialize conflicting
 * writers and reconcile any uncertain admission before granting another write.
 * @internal
 */
export function dockerAdmission(input: Scope) {
  const { base, connection, authorize } = bindScope(input);
  return async (name: string, expected: string, command: readonly string[]) => {
    let result: unknown;
    try {
      if (!isPodName(name) || !fullId(expected)) throw TypeError('Invalid Docker exec identity');
      const argv = snapshot(command);
      requireAuthority(authorize, name, base.dockerd);
      result = await dispatch(connection, { ...base, name, expected, argv, action: 'admission' });
    } catch (error) {
      throw new DockerMutationError(
        error instanceof DockerTransportError ? 'indeterminate' : 'not-applied',
        error,
      );
    }
    if (result && typeof result === 'object') {
      const r = result as Record<string, unknown>;
      if (
        Object.keys(r).length === 6 &&
        r.phase === 'admitted' &&
        r.instanceId === expected &&
        fullId(r.execId) &&
        positive(r.pid) &&
        positive(r.initPid) &&
        typeof r.startedAt === 'string' &&
        /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(r.startedAt) &&
        Number.isFinite(Date.parse(r.startedAt))
      ) {
        return {
          instanceId: expected,
          execId: r.execId,
          pid: r.pid,
          initPid: r.initPid,
          startedAt: r.startedAt,
        };
      }
      if (Object.keys(r).length === 2) {
        if (r.phase === 'preflight') {
          if (r.reason === 'unsupported')
            throw new DockerMutationError('not-applied', new DockerUnsupportedError());
          if (r.reason === 'unavailable')
            throw new DockerMutationError('not-applied', Error('Docker exec unavailable'));
          if (r.replaced === null || (fullId(r.replaced) && r.replaced !== expected))
            throw new DockerMutationError(
              'not-applied',
              new PodReplacedError(expected, r.replaced ?? undefined),
            );
        }
        if (r.phase === 'refused' && r.status === 409)
          throw new DockerMutationError('failed', Error('Engine refused exec registration'));
      }
    }
    throw new DockerMutationError('indeterminate', new DockerTransportError());
  };
}
