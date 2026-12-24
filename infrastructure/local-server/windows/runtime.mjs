import { lstatSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

// Node walks parent directories before reporting a missing dependency.
// A build inside a checkout could therefore pass with an incomplete payload.
export function verifyStageLocation(target) {
  let parent = dirname(resolve(target));
  for (;;) {
    if (lstatSync(parent).isSymbolicLink() ||
        lstatSync(join(parent, "node_modules"), { throwIfNoEntry: false }))
      throw Error("Choose a standalone staging location without links or ancestor node_modules.");
    const next = dirname(parent);
    if (parent === next) return;
    parent = next;
  }
}

// npm can place a production dependency either beside the API or at the
// workspace root. Follow the installed graph, never the workspace links.
// npm stores keys with "/" separators even on Windows.
function dependency(packages, from, name) {
  if (!/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(name))
    throw Error("Invalid runtime package name");
  while (from) {
    const local = from + "/node_modules/" + name;
    if (packages[local]) return local;
    const parent = from.lastIndexOf("/node_modules/");
    from = parent === -1 ? "" : from.slice(0, parent);
  }
  const root = "node_modules/" + name;
  return packages[root] ? root : undefined;
}

export function hoistedRuntime(installed, locked, api) {
  const seen = new Set(), roots = new Set();
  function visit(key) {
    if (seen.has(key)) return;
    seen.add(key);
    const pkg = installed[key];
    const expected = locked[key];
    if (!pkg || !expected || pkg.version !== expected.version || pkg.integrity !== expected.integrity)
      throw Error("Install locked production dependencies before staging: " + key);
    if (pkg.link) {
      if (key !== "node_modules/@ezpos/contracts" || pkg.resolved !== "packages/contracts" ||
          expected.resolved !== pkg.resolved)
        throw Error("Unexpected runtime workspace link: " + key);
      return visit(pkg.resolved);
    }
    if (key.startsWith("node_modules/") && !key.includes("/node_modules/"))
      roots.add(key);
    const names = { ...pkg.dependencies, ...pkg.peerDependencies, ...pkg.optionalDependencies };
    for (const name of Object.keys(names)) {
      const target = dependency(installed, key, name);
      if (target) visit(target);
      else if (!pkg.optionalDependencies?.[name] && !pkg.peerDependenciesMeta?.[name]?.optional)
        throw Error("Missing runtime dependency " + name + " for " + key);
    }
  }
  visit(api);
  // cp copies entire trees, including any nested development-only packages
  // that would be invisible to a traversal of production imports alone.
  const trees = [api, ...roots];
  for (const [key, pkg] of Object.entries(installed)) {
    if (pkg.dev !== true && locked[key]?.dev !== true) continue;
    if (trees.some(tree => key === tree || key.startsWith(tree + "/node_modules/")))
      throw Error("Development dependency in staging input: " + key);
  }
  return [...roots].sort();
}
