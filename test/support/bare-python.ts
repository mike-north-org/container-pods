/** Select the interpreter explicitly so live cases exercise the public node option. */
import { isAbsolute } from 'node:path';

/** Local and CI runs supply the interpreter through the same test entry point. */
export function bareTestPython(): string {
  const path = process.env.BARE_TEST_PYTHON;
  if (!path || !isAbsolute(path)) {
    throw new Error('Set BARE_TEST_PYTHON to the absolute path to Python 3.12 or later');
  }
  return path;
}
