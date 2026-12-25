/** Compile test-only Python transformations and verify execution outside driver error handling. */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach } from 'vitest';
import type { ExecRequest } from '../../src/exec.js';

/** Instrument the first changed statement, including faults that terminate via os._exit. */
export function checkedSource(
  python: string,
  name: string,
  source: string,
  change: (source: string) => string,
  marker: string,
) {
  const modified = change(source);
  const before = source.split('\n'),
    after = modified.split('\n');
  const line = after.findIndex((text, i) => text !== before[i]);
  const statement = after[line];
  if (!statement) throw Error(name + ': missing injection anchor');
  const indent = statement.slice(0, statement.length - statement.trimStart().length);
  after.splice(line, 0, indent + 'open(' + JSON.stringify(marker) + ',"ab").close()');
  const result = after.join('\n');
  const compiled = spawnSync(
    python,
    ['-I', '-S', '-B', '-c', 'import sys; compile(sys.stdin.buffer.read(), "<injection>", "exec")'],
    { input: result, encoding: 'utf8' },
  );
  if (compiled.status !== 0) throw Error(name + ': compile failed ' + compiled.stderr);
  return result;
}

// An operation can dispatch several helpers. Its injection must run at least
// once, even if an earlier dispatch only performs an image or identity lookup.
const markers = new Map<string, string>();
const failures: unknown[] = [];
let directory: string | undefined;
afterEach(() => {
  try {
    if (failures.length) throw failures[0];
    for (const [name, path] of markers)
      if (!existsSync(path)) throw Error(name + ': injection marker not reached');
  } finally {
    if (directory) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
    markers.clear();
    failures.length = 0;
  }
});

/** Apply only to Python source, never flags, timeout arguments or caller data. */
export function inject(request: ExecRequest, name: string, change: (source: string) => string) {
  try {
    const args = [...(request.args ?? [])];
    const index = args.indexOf('-c') + 1;
    const source = args[index];
    if (!index || !source) throw Error(name + ': missing Python source');
    directory ??= mkdtempSync(join(tmpdir(), 'pod-injection-'));
    const path = markers.get(name) ?? join(directory, String(markers.size));
    markers.set(name, path);
    args[index] = checkedSource(request.command, name, source, change, path);
    return args;
  } catch (error) {
    failures.push(error);
    throw error;
  }
}
