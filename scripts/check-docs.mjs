import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";

// Follow local links in maintained guides. Historical reports are destinations
// only, since their text refers to the revision under review at the time.
const active = [
  "README.md", "docs/index.md", "docs/DEPLOYMENT.md", "docs/SECURITY.md",
  "docs/STOREFRONT-DEPLOYMENT.md", "docs/ONLINE-STORE-OPERATIONS.md",
  "docs/INTEGRATIONS-OPERATIONS.md", "docs/backup-restore/README.md",
  "docs/barcode-module/README.md", "docs/developer/README.md",
  "docs/percentage-pricing/operator-and-release-guide.md", "docs/inventory-health.md",
  "docs/batch-operator-guide.md", "docs/stock-transfers.md",
  "docs/multi-terminal/checkout-ownership.md", "docs/multi-terminal/phase-12-recovery-and-limits.md",
  "docs/multi-terminal/phase-13-shift-guide.md", "infrastructure/local-server/README.md",
  "examples/nextjs-storefront/README.md", "examples/php-storefront/README.md",
  "docs/roadmap/P3_ADVANCED_FEATURES_PLAN.md", "docs/roadmap/P5_P6_PLAN.md",
  "docs/roadmap/POS_GAP_CLOSURE_TRACKER.md",
  "docs/features/receipts/RECEIPT_INVOICE_IMPLEMENTATION.md",
  "docs/features/procurement/SMART_PROCUREMENT_IMPLEMENTATION.md",
];

function markdown(text) {
  let fence;
  return text.split(/\r?\n/).map(line => {
    const marker = line.match(/^ {0,3}(\x60{3,}|~{3,})/);
    if (fence) {
      if (marker?.[1].startsWith(fence)) fence = undefined;
      return "";
    }
    if (marker) {
      fence = marker[1];
      return "";
    }
    return line;
  }).join("\n");
}

function headings(text) {
  const ids = new Set();
  for (const [, title] of text.matchAll(/^ {0,3}#{1,6}\s+(.+)$/gm)) {
    const base = title.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}_ -]/gu, "").replaceAll(" ", "-");
    let id = base;
    for (let i = 1; ids.has(id); i++) id = base + "-" + i;
    ids.add(id);
  }
  return ids;
}

export function checkDocs(root, documents, paths) {
  const errors = [];
  const entries = new Map();
  const sources = new Map();
  const source = file => {
    if (!sources.has(file)) sources.set(file, markdown(readFileSync(join(root, file), "utf8")));
    return sources.get(file);
  };

  // Walk segments explicitly so wrong-case links fail on Windows too.
  function exists(file) {
    let directory = root;
    for (const part of file.split("/")) {
      if (!entries.has(directory)) {
        entries.set(directory, new Set(readdirSync(directory)));
      }
      if (!entries.get(directory).has(part)) return false;
      directory = join(directory, part);
      if (lstatSync(directory).isSymbolicLink()) return false;
    }
    return true;
  }

  for (const file of paths) {
    if (!exists(file)) errors.push("Missing entry point or wrong case: " + file);
  }
  for (const file of documents) {
    if (!exists(file)) {
      errors.push("Missing active document: " + file);
      continue;
    }
    const text = source(file).replace(/(\x60+)[^\n]*?\1/g, "");
    // Inline links/images and local reference definitions, including <paths with spaces>.
    const links = /(?:\]\(\s*|^ {0,3}\[[^\]\n]+\]:\s*)(?:<([^>\n]+)>|([^\s)]+))/gm;
    for (const match of text.matchAll(links)) {
      const href = match[1] ?? match[2];
      if (/^(?:https?:|mailto:|\/\/)/i.test(href)) continue;
      const where = file + ":" + text.slice(0, match.index).split("\n").length + " " + href;
      try {
        const [url, fragment] = href.split("#", 2);
        const path = decodeURIComponent(url.split("?")[0]);
        const target = path ? posix.join(posix.dirname(file), path).replace(/\/$/, "") : file;
        if (/^\/|[:\\\0]/.test(path) || /^\.\.(\/|$)/.test(target)) {
          errors.push(where + " — outside repository or invalid path");
        } else if (!exists(target)) {
          errors.push(where + " — missing target or wrong case");
        } else if (fragment && target.endsWith(".md") && !headings(source(target)).has(decodeURIComponent(fragment))) {
          errors.push(where + " — missing heading");
        }
      } catch (error) {
        errors.push(where + " — " + error.message);
      }
    }
  }
  return errors;
}

export function checkRepository(root) {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const paths = new Set([
    "package-lock.json", ".github/workflows/ci.yml", ".dockerignore", ".env.production.example",
    "docker-compose.yml", "docker-compose.staging.yml", "scripts/check-docs.test.mjs",
    ...manifest.workspaces.map(dir => dir + "/package.json"),
  ]);
  for (const command of Object.values(manifest.scripts)) {
    for (const [, dir] of command.matchAll(/(?:-w|--prefix)\s+([\w./-]+)/g)) paths.add(dir + "/package.json");
    for (const [, file] of command.matchAll(/\b(scripts\/[\w./-]+\.mjs)\b/g)) paths.add(file);
  }
  const architecture = readdirSync(join(root, "docs/architecture"))
    .filter(name => name.endsWith(".md")).map(name => "docs/architecture/" + name);
  return checkDocs(root, [...active, ...architecture], paths);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const errors = checkRepository(fileURLToPath(new URL("../", import.meta.url)));
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exitCode = 1;
  } else console.log("Active documentation and root entry points verified.");
}
