/** Run an installed example and require a single deliberate post-creation failure. */
import { resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

/** Reject early failures and any cleanup failure alongside the intended one. */
export function assertExpectedFailure(error) {
  const expected =
    'Template launch failed: {"kind":"create","status":"failed","error":"Template step failed","providerDiagnostic":"induced failure after instance creation"}';
  if (
    !(error instanceof AggregateError) ||
    error.errors.length !== 1 ||
    !(error.errors[0] instanceof Error) ||
    error.errors[0].message !== expected
  )
    throw error;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) throw new Error('Expected installed example path');
  process.env.LXD_EXAMPLE_FAIL_AFTER_CREATE = '1';
  const { main } = await import(pathToFileURL(resolve(process.argv[2])).href);
  let failure;
  try {
    await main();
  } catch (error) {
    failure = error;
  }
  if (!failure) throw new Error('Expected induced failure');
  assertExpectedFailure(failure);
}
