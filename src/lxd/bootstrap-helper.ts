/** Encode the packaged host worker without placing caller input in arguments. */
import { readFileSync } from 'node:fs';

/** Build arguments containing only fixed worker code, split below per-argument limits. */
export function buildBootstrapHelper(source: string): readonly string[] {
  const encoded = Buffer.from(source, 'utf8').toString('base64');
  const chunks = encoded.match(/.{1,32768}/g) ?? [];
  return [
    '-e',
    'eval(Buffer.from(process.argv.slice(1).join(""),"base64").toString("utf8"))',
    ...chunks,
  ];
}

/** Load the worker shipped with the package for execution on the target host. */
export function loadBootstrapHelper(): readonly string[] {
  const source = readFileSync(
    new URL('../../dist/lxd/bootstrap-worker.cjs', import.meta.url),
    'utf8',
  );
  return buildBootstrapHelper(source);
}
