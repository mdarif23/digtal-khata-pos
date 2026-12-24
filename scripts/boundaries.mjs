import { posix as path } from "node:path";
import ts from "typescript";

const applications = new Map([
  ["ezPosBackend", "ezposbackend"], ["pos", "pos"], ["ezPosDesktop", "ezpos-desktop"],
  ["ezPosMobile", "ezpos-mobile"], ["ezPosHardwareBridge", "ezpos-hardware-bridge"],
  ["ezPosWebsite", "ezposwebsite"], ["ezPosStorefront", "ezposstorefront"],
]);

function unwrap(node) {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) ||
    ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node))
    node = node.expression;
  return node;
}

// Evaluate only literal strings. Never execute application code while checking imports.
function literalString(expression) {
  const node = unwrap(expression);
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = literalString(node.left), right = literalString(node.right);
    if (left !== undefined && right !== undefined) return left + right;
  }
  if (ts.isTemplateExpression(node)) {
    let value = node.head.text;
    for (const span of node.templateSpans) {
      const part = literalString(span.expression);
      if (part === undefined) return;
      value += part + span.literal.text;
    }
    return value;
  }
}

function reference(node, verbatim) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
    const clause = ts.isImportDeclaration(node) ? node.importClause : node;
    const bindings = ts.isImportDeclaration(node) ? clause?.namedBindings : node.exportClause;
    // Backend tsc enables verbatimModuleSyntax. Inline type-only specifiers
    // there emit import {} / export {} and still load the target at runtime.
    const namedTypes = !verbatim && bindings && (ts.isNamedImports(bindings) || ts.isNamedExports(bindings)) &&
      bindings.elements.length > 0 && bindings.elements.every(e => e.isTypeOnly);
    return [node.moduleSpecifier, clause?.isTypeOnly || (!clause?.name && namedTypes)];
  }
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return [node.argument.literal, true];
  if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference))
    return [node.moduleReference.expression, node.isTypeOnly];
  if (ts.isCallExpression(node)) {
    const callee = unwrap(node.expression);
    if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) &&
        callee.expression.text === "vi" &&
        /^(?:mock|doMock|unmock|doUnmock|importActual|importMock)$/.test(callee.name.text))
      return [node.arguments[0], false];
    if (callee.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(callee) && callee.text === "require") ||
      (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) &&
        callee.expression.text === "module" && callee.name.text === "require"))
      return [node.arguments[0], false];
  }
}

// Windows resolves workspace directories case-insensitively. Match only the
// workspace root, preserving the exact path below it for exception checks.
const appRoots = new Map();
for (const [dir, pkg] of applications) {
  appRoots.set(dir.toLowerCase(), dir);
  appRoots.set(pkg, dir);
}

function resolve(file, specifier) {
  const app = file.split("/")[0];
  const name = specifier.replaceAll("\\", "/").split(/[?#]/)[0];
  let target = name;
  if (name.startsWith(".")) target = path.join(path.dirname(file), name);
  else if (name.startsWith("@/")) target = app + "/src/" + name.slice(2);
  else if (app === "pos" && /^\/?src\//.test(name)) target = path.join(app, name);
  target = path.normalize(target).replace(/^\//, "").replace(/\/$|\.[cm]?[jt]sx?$/, "");
  // A relative path through an npm workspace link can bypass package exports.
  const installed = target.match(/(?:^|\/)node_modules\/(.+)$/i);
  if (installed) target = installed[1].replace(/^@ezpos\//i, "packages/");
  const root = target.split("/")[0];
  const dir = appRoots.get(root.toLowerCase());
  return dir ? dir + target.slice(root.length) : target;
}

// A type reference and a value import of the same module count as one runtime edge.
export function imports(file, source, forbidden = []) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
  const entry = publicEntry.test(file);
  const records = new Map();
  const verbatim = file.startsWith("ezPosBackend/");
  function visit(node) {
    if (entry && ts.isExportDeclaration(node) &&
        (!node.exportClause || !ts.isNamedExports(node.exportClause))) {
      forbidden.push(file + " must name each public export");
    }
    const ref = reference(node, verbatim);
    const specifier = ref?.[0] && literalString(ref[0]);
    if (specifier !== undefined) {
      const typeOnly = Boolean(ref[1]);
      if (!records.has(specifier) || !typeOnly)
        records.set(specifier, {file, specifier, target: resolve(file, specifier), typeOnly});
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return [...records.values()];
}

const native = /^(ezPosDesktop|ezPosMobile)\//;
const backendRoot = /^ezPosBackend\/src\/modules\/([^/]+)(?:\/|$)/;
const featureRoot = /^pos\/src\/features\/([^/]+)(?:\/|$)/;
// A feature may provide several independent entry points so a query does
// not import an entire UI. Nested helpers and test files remain private.
const publicEntry = /^pos\/src\/features\/[^/]+\/public\/[a-z][a-z0-9]*(?:-[a-z0-9]+)*(?:\.tsx?)?$/;
const testFile = /(?:\.(?:test|spec)\.|\/(?:__tests__|test)\/)/;

function checkImport({file, target, specifier, typeOnly}, errors) {
  const edge = file + " -> " + specifier;
  // Device session adapters may call sales. Checkout policy must stay usable
  // without importing those adapters, even if the cycle baseline changes.
  if (!typeOnly && !testFile.test(file) && file.startsWith("ezPosBackend/src/modules/sales/") &&
      /^ezPosBackend\/src\/modules\/auth(?:\/|$)/i.test(target)) {
    errors.forbidden.push(edge);
  }
  const shared = file.match(/^packages\/([^/]+)\/src\//)?.[1];
  if (shared) {
    if (shared === "contracts" && specifier === "zod") return;
    if (!specifier.startsWith(".") || !target.startsWith("packages/" + shared + "/src/"))
      errors.forbidden.push(edge);
    return;
  }
  const destination = target.split("/")[0];
  if (applications.has(destination) && destination !== file.split("/")[0]) {
    errors.forbidden.push(edge);
  } else if (/^(?:packages|@ezpos\/[^/]+)\//i.test(target)) {
    (native.test(file) ? errors.native : errors.forbidden).push(edge);
  } else {
    const feature = file.match(featureRoot)?.[1];
    const other = target.match(/^pos\/src\/features\/([^/]+)\/(.+)$/);
    if (feature && other && other[1] !== feature && other[2] !== "index" && !publicEntry.test(target))
      errors.features.push(file + " -> " + target);
  }
}

// Count all non-test domains, even ones with no outgoing imports. A runtime
// edge participates in a cycle exactly when its target can reach its source.
function graph(root, files) {
  const domains = new Map();
  const edges = [];
  for (const [file, imports] of files) {
    const from = file.match(root)?.[1];
    if (!from || testFile.test(file)) continue;
    if (!domains.has(from)) domains.set(from, {runtime: 0, typeOnly: 0, targets: new Set(), typeTargets: new Set()});
    const domain = domains.get(from);
    for (const {target, typeOnly} of imports) {
      const to = target.match(root)?.[1];
      if (!to || from === to) continue;
      if (typeOnly) {
        domain.typeOnly++;
        domain.typeTargets.add(to);
      } else {
        domain.runtime++;
        domain.targets.add(to);
        edges.push({file, target, from, to});
      }
    }
  }
  const reachable = new Map();
  for (const start of domains.keys()) {
    const seen = new Set([start]);
    for (const domain of seen)
      for (const next of domains.get(domain)?.targets ?? []) seen.add(next);
    reachable.set(start, seen);
  }
  const cycles = edges.filter(({from, to}) => reachable.get(to)?.has(from))
    .map(({file, target}) => file + " -> " + target);
  const inventory = {};
  let runtime = 0, typeOnly = 0, pairs = 0, reciprocalPairs = 0;
  for (const name of [...domains.keys()].sort()) {
    const entry = domains.get(name);
    runtime += entry.runtime;
    typeOnly += entry.typeOnly;
    pairs += entry.targets.size;
    for (const to of entry.targets)
      if (name < to && domains.get(to)?.targets.has(name)) reciprocalPairs++;
    inventory[name] = {
      runtime: entry.runtime, typeOnly: entry.typeOnly,
      runtimeTargets: [...entry.targets].sort(), typeTargets: [...entry.typeTargets].sort(),
    };
  }
  const summary = {domains: domains.size, runtime, typeOnly, pairs, reciprocalPairs, cycleEdges: cycles.length};
  return {cycles, report: {summary, inventory}};
}

export function review(files, { checkEntries = false } = {}) {
  const errors = {forbidden: [], features: [], native: []};
  const modules = new Map();
  for (const [file, source] of files) {
    const edges = imports(file, source, errors.forbidden);
    if (backendRoot.test(file) || featureRoot.test(file)) modules.set(file, edges);
    for (const edge of edges) checkImport(edge, errors);
  }
  if (checkEntries) {
    for (const edges of modules.values()) {
      for (const {file, target} of edges) {
        if (publicEntry.test(target) && !modules.has(target + ".ts") && !modules.has(target + ".tsx"))
          errors.forbidden.push(file + " -> missing public entry " + target);
      }
    }
  }
  const backend = graph(backendRoot, modules);
  const pos = graph(featureRoot, modules);
  return {...errors, backend: backend.cycles, report: {backend: backend.report, pos: pos.report}};
}

export function violations(file, source) {
  const {forbidden, features, native} = review([[file, source]]);
  return [...forbidden, ...features, ...native];
}

// Keep each list independent. A deleted or moved import cannot donate its
// exception to another caller. Newly created cycles fail even for old modules.
export function compareEdges(actual, approved) {
  const remaining = new Set();
  const errors = [];
  for (const edge of approved) {
    if (remaining.has(edge)) errors.push("Duplicate exception: " + edge);
    remaining.add(edge);
  }
  for (const edge of new Set(actual)) {
    if (!remaining.delete(edge)) errors.push(edge);
  }
  for (const edge of remaining) errors.push("Remove obsolete exception: " + edge);
  return errors;
}
