/** Compile test-only Python transformations and verify execution outside driver error handling. */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach } from 'vitest';
import type { ExecRequest } from '../../src/exec.js';

/** Each edit identifies its target by the literal anchor or capture pattern. */
export interface Rewrite {
  /** All edits are mandatory, including setup edits in a composite injection. */
  replace(
    anchor: string | RegExp,
    replacement: string | ((match: string, capture: string) => string),
  ): Rewrite;
}

/** The fault selects its execution point explicitly with __hit__(), including
 * expression edits and branches that terminate the helper without a receipt. */
export function checkedSource(
  python: string,
  name: string,
  source: string,
  change: (source: Rewrite) => Rewrite,
  marker: string,
) {
  let result = source;
  const edits: Rewrite = {
    replace(anchor, replacement) {
      const matches =
        typeof anchor === 'string'
          ? result.split(anchor).length - 1
          : [...result.matchAll(new RegExp(anchor, 'g'))].length;
      if (matches !== 1)
        throw Error(
          name +
            ' replacement ' +
            JSON.stringify(String(anchor)) +
            ' must match exactly once, got ' +
            String(matches),
        );
      result =
        typeof replacement === 'string'
          ? result.replace(anchor, () => replacement)
          : result.replace(anchor, replacement);
      return edits;
    },
  };
  change(edits);
  if (result.split('__hit__()').length !== 2)
    throw Error(name + ': expected one explicit fault marker');
  result = result.replace('__hit__()', () => 'open(' + JSON.stringify(marker) + ',"ab").close()');
  const compiled = spawnSync(
    python,
    ['-I', '-S', '-B', '-c', 'import sys; compile(sys.stdin.buffer.read(), "<injection>", "exec")'],
    { input: result, encoding: 'utf8' },
  );
  if (compiled.status !== 0) throw Error(name + ': compile failed ' + compiled.stderr);
  return result;
}

// Each dispatch must produce its own evidence, even for repeated fault names.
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
export function inject(request: ExecRequest, name: string, change: (source: Rewrite) => Rewrite) {
  try {
    const args = [...(request.args ?? [])];
    const index = args.indexOf('-c') + 1;
    const source = args[index];
    if (!index || !source) throw Error(name + ': missing Python source');
    directory ??= mkdtempSync(join(tmpdir(), 'pod-injection-'));
    const path = join(directory, String(markers.size));
    markers.set(name + ' #' + String(markers.size + 1), path);
    args[index] = checkedSource(request.command, name, source, change, path);
    return args;
  } catch (error) {
    failures.push(error);
    throw error;
  }
}

/** Select only the dispatch that can execute the fault, excluding unrelated preflight reads. */
export function frameOf(req: ExecRequest) {
  return JSON.parse(
    Buffer.from(req.stdin ?? '')
      .subarray(4)
      .toString(),
  ) as { action: string; name: string };
}
