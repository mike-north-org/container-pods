/** Enforce the archive's public entries and statically auditable import boundary. */
import { isBuiltin } from 'node:module';
import ts from 'typescript';

/** Require the independently specified public subpaths to be advertised. */
export function requiredEntries(exports) {
  for (const entry of ['.', './conformance', './readers', './process']) {
    if (!Object.hasOwn(exports, entry)) throw new Error(`Missing export ${entry}`);
  }
}

/** Check literal imports against runtime dependencies; resolve must reject missing modules from the installed importer, using the supplied import kind. */
export function auditSpecifiers(source, dependencies, resolve) {
  const tree = ts.createSourceFile(
    'module.js',
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  function check(node) {
    let specifier;
    let kind = 'import';
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
      specifier = node.moduleSpecifier;
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument))
      specifier = node.argument.literal;
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      specifier = node.arguments[0];
      if (ts.isIdentifier(node.expression)) kind = 'require';
      if (!specifier || !ts.isStringLiteral(specifier)) throw new Error('Nonliteral module import');
    }
    if (specifier) {
      if (!ts.isStringLiteral(specifier)) throw new Error('Nonliteral module specifier');
      const name = specifier.text;
      if (!name.startsWith('.') && !isBuiltin(name)) {
        const parts = name.split('/');
        const pkg = name.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
        if (!Object.hasOwn(dependencies, pkg))
          throw new Error(`Undeclared runtime dependency: ${name}`);
      }
      resolve(name, kind);
    }
    ts.forEachChild(node, check);
  }
  check(tree);
}
