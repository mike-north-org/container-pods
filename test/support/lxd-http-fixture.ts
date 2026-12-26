/** Adapt a stateful command fixture to verified HTTP mutation requests. */
import type { Exec } from '../../src/exec.js';
import { FakeLxd } from './fake-lxd.js';

/** Keep provider observations in the fixture while answering connection identity probes independently. */
export function lxdHttpFixture(exec: Exec, project: string, holdOperation = false): Exec {
  const identity = new FakeLxd(project);
  return (request) => {
    const args = request.args ?? [];
    const path = args.at(-1) ?? '';
    if (request.command === 'printenv' || (request.command === 'env' && args[2] === 'remote'))
      return identity.exec(request);
    if (
      request.command === 'env' &&
      args[2] === 'query' &&
      path === `/1.0?project=${encodeURIComponent(project)}`
    )
      return identity.exec(request);
    if (request.command !== 'curl') return exec(request);
    const url = new URL(path);
    if (url.pathname === '/1.0') return identity.exec(request);
    if (holdOperation && url.pathname === '/1.0/operations/fixture/wait')
      return Promise.resolve({
        exitCode: 0,
        signal: null,
        stderr: '',
        stdout: 'HTTP/1.1 200 OK\r\n\r\n{"metadata":{"status_code":103}}',
      });
    const methodIndex = args.indexOf('--request');
    if (methodIndex < 0) return identity.exec(request);
    const method = args[methodIndex + 1] ?? '';
    const query = ['LXC_ALIASES=1', 'lxc', 'query', '--request', method];
    if (request.stdin !== undefined) query.push('--data', String(request.stdin));
    query.push('--raw', '--', `${url.pathname}${url.search}`);
    return exec({ command: 'env', args: query }).then((response) => {
      if (response.exitCode === 0 && response.signal === null)
        return {
          ...response,
          stdout: holdOperation
            ? 'HTTP/1.1 200 OK\r\n\r\n{"type":"async","operation":"/1.0/operations/fixture"}'
            : 'HTTP/1.1 200 OK\r\n\r\n{"type":"sync"}',
        };
      return {
        ...response,
        exitCode: 22,
        stdout: `HTTP/1.1 400 Bad Request\r\n\r\n${JSON.stringify({ type: 'error', error_code: 400, error: response.stderr })}`,
      };
    });
  };
}
