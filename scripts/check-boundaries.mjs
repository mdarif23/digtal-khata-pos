import { readFileSync, readdirSync } from "node:fs";
import { applicationRoots, compareEdges, review } from "./boundaries.mjs";

const read = file => readFileSync(file, "utf8");
function* sources() {
  const mobile = applicationRoots["ezpos-mobile"];
  const roots = [
    "packages/contracts/src", "packages/pos-core/src", "packages/windows-printer/src",
    ...Object.values(applicationRoots).map(dir => dir + "/src"), mobile + "/app",
  ];
  for (const dir of roots) {
    for (const entry of readdirSync(dir, { recursive: true })) {
      if (!/\.[cm]?[jt]sx?$/.test(entry)) continue;
      const file = dir + "/" + entry.replaceAll("\\", "/");
      yield [file, read(file)];
    }
  }
  yield [mobile + "/index.ts", read(mobile + "/index.ts")];
}

const lists = {
  features: "existing-feature-imports.txt",
  native: "existing-native-imports.txt",
  backend: "existing-backend-cycles.txt",
};
const actual = review(sources(), {checkEntries: true});
const errors = [...actual.forbidden];
for (const [group, name] of Object.entries(lists)) {
  const approved = read(new URL(name, import.meta.url)).split(/\r?\n/).filter(Boolean);
  errors.push(...compareEdges(actual[group], approved));
}

// Check actual lock entries, including nested copies of singleton runtimes.
const lock = JSON.parse(read("package-lock.json")).packages;
for (const name of ["react", "react-dom", "zod"]) {
  const copies = Object.keys(lock).filter(key => key.endsWith("node_modules/" + name));
  if (copies.length !== 1) errors.push(`Expected one ${name} installation, found ${copies.join(", ")}`);
}
if (errors.length) {
  console.error(errors.join("\n"));
  process.exitCode = 1;
} else if (process.argv.includes("--report")) {
  console.log(JSON.stringify(actual.report, null, 2));
} else {
  console.log("Checked shared packages, applications, POS features, backend cycles and runtime dependencies.");
}
