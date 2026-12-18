/** Inject a failure or barrier inside the real node helper, at the selected boundary. */
import type { ExecRequest } from '../../src/exec.js';

/** Replace one statement in the inline helper while keeping interpreter preflight intact. */
export function injectBareSource(request: ExecRequest, statement: string, replacement: string) {
  const args = [...(request.args ?? [])];
  const script = args[4] ?? '';
  const wrapped = script.lastIndexOf('\nexec(');
  const source: unknown = JSON.parse(script.slice(wrapped + '\nexec('.length, -1));
  if (typeof source !== 'string' || !source.includes(statement)) {
    throw new Error('Missing node injection boundary: ' + statement);
  }
  args[4] =
    script.slice(0, wrapped) +
    '\nexec(' +
    JSON.stringify(source.replace(statement, replacement)) +
    ')';
  return { ...request, args };
}
