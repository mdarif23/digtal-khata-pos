import { readFileSync, readdirSync } from "node:fs";
import { violations } from "./boundaries.mjs";

const read = file => readFileSync(file, "utf8");
const legacy = new Set(read("scripts/existing-feature-imports.txt").split(/\r?\n/).filter(Boolean));
const errors = [];
for (const dir of ["packages/contracts/src", "packages/pos-core/src", "pos/src", "ezPosBackend/src"]) {
  for (const entry of readdirSync(dir, { recursive: true })) {
    if (!/\.[cm]?[jt]sx?$/.test(entry)) continue;
    const file = dir + "/" + entry.replaceAll("\\", "/");
    const source = read(file);
    if (dir === "ezPosBackend/src" && !/@ezpos|packages\//.test(source)) continue;
    for (const edge of violations(file, source)) {
      if (!legacy.delete(edge)) errors.push(edge);
    }
  }
}
for (const edge of legacy) errors.push("Remove obsolete exception: " + edge);

// Check actual lock entries, including nested copies of singleton runtimes.
const lock = JSON.parse(read("package-lock.json")).packages;
for (const name of ["react", "react-dom", "zod"]) {
  const copies = Object.keys(lock).filter(key => key.endsWith("node_modules/" + name));
  if (copies.length !== 1) errors.push(`Expected one ${name} installation, found ${copies.join(", ")}`);
}
if (errors.length) {
  console.error(errors.join("\n"));
  process.exitCode = 1;
} else {
  console.log("Checked package imports, feature boundaries and runtime dependencies.");
}
