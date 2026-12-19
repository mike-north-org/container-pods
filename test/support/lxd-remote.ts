/** Model the default remote for command doubles that only inspect lifecycle requests. */
import type { Exec } from '../../src/exec.js';

/** Preserve all requests except the client's default-remote lookup. */
export function withLocalRemote(exec: Exec): Exec {
  return (request) =>
    request.args?.[2] === 'remote'
      ? Promise.resolve({ exitCode: 0, signal: null, stdout: 'local\n', stderr: '' })
      : exec(request);
}
