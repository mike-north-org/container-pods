/** Enforce source and archive boundaries independent of compiler output. */

/** Every published target must identify a file in the archive. */
export function validateExports(exports, files) {
  if (typeof exports === 'string') {
    if (!exports.startsWith('./') || !files.includes(exports.slice(2)))
      throw new Error(`Missing export target: ${exports}`);
  } else if (exports && typeof exports === 'object') {
    for (const value of Object.values(exports)) validateExports(value, files);
  }
}

/** Public modules are ESM; the bundled host worker runs as a standalone CommonJS script. */
export function validateModules(files, scopeType) {
  for (const file of files) {
    if (file === 'dist/lxd/bootstrap-worker.cjs') continue;
    if (file.endsWith('.cjs') || (file.endsWith('.js') && scopeType(file) === 'commonjs'))
      throw new Error(`CommonJS archive module: ${file}`);
  }
}

/** Tests and fixtures belong outside the library source tree. */
export function validateSourcePaths(paths) {
  for (const path of paths) {
    if (
      /(^|\/)(?:__tests__|__fixtures__|(?:[\w]+[-_])?fixtures)(?:\/|$)/i.test(path) ||
      /\.(?:test|spec|fixture)\.[^/]+$/i.test(path)
    )
      throw new Error(`Forbidden source path: ${path}`);
  }
}
