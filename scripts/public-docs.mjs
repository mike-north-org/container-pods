/** Find declaration members lacking editor-visible summaries, including nested types. */
import ts from 'typescript';

export function undocumentedMembers(root) {
  const missing = [];
  function visit(node) {
    if (
      (node.name && ts.isPrivateIdentifier(node.name)) ||
      node.modifiers?.some(
        (modifier) =>
          modifier.kind === ts.SyntaxKind.PrivateKeyword ||
          modifier.kind === ts.SyntaxKind.ProtectedKeyword,
      )
    )
      return;
    if (node.name && ts.isComputedPropertyName(node.name)) return;
    if (
      ts.isPropertySignature(node) ||
      ts.isMethodSignature(node) ||
      ts.isPropertyDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isConstructorDeclaration(node)
    ) {
      if (!ts.getJSDocCommentsAndTags(node).some((doc) => ts.isJSDoc(doc) && doc.comment)) {
        const file = node.getSourceFile();
        missing.push({
          name: node.name?.getText() ?? 'constructor',
          file: file.fileName,
          line: file.getLineAndCharacterOfPosition(node.getStart()).line + 1,
        });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(root);
  return missing;
}
