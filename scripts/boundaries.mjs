import { posix as path } from "node:path";
import ts from "typescript";

// Parse actual imports, including re-exports, type imports and lazy routes.
function imports(file, source) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
  const names = new Set();
  function visit(node) {
    let specifier;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) specifier = node.moduleSpecifier;
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) specifier = node.argument.literal;
    if (ts.isExternalModuleReference(node)) specifier = node.expression;
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
      specifier = node.arguments[0];
    }
    if (specifier && ts.isStringLiteralLike(specifier)) names.add(specifier.text);
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return names;
}

export function violations(file, source) {
  const errors = [];
  const shared = file.match(/^packages\/([^/]+)\/src\//)?.[1];
  const feature = file.match(/^pos\/src\/features\/([^/]+)\//)?.[1];
  for (const specifier of imports(file, source)) {
    const local = specifier.startsWith(".");
    const target = path.normalize(local ? path.join(path.dirname(file), specifier)
      : specifier.replace(/^@\//, "pos/src/")).replace(/\.[jt]sx?$/, "");
    if (shared) {
      if (shared === "contracts" && specifier === "zod") continue;
      if (!local || !target.startsWith(`packages/${shared}/src/`)) errors.push(`${file} -> ${specifier}`);
      continue;
    }
    if (target.startsWith("packages/") || /^@ezpos\/[^/]+\//.test(target)) {
      errors.push(`${file} -> ${specifier}`);
    }
    const other = target.match(/^pos\/src\/features\/([^/]+)\/(.+)$/);
    if (feature && other && other[1] !== feature && other[2] !== "index") {
      errors.push(`${file} -> ${target}`);
    }
  }
  return errors;
}
