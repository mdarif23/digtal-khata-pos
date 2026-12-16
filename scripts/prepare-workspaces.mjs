import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

// Production images copy precompiled modules and omit the compiler.
if (process.env.NODE_ENV !== "production" || process.env.npm_config_include?.includes("dev")) {
  const require = createRequire(import.meta.url);
  execFileSync(process.execPath, [require.resolve("typescript/bin/tsc"), "-b",
    "packages/contracts", "packages/pos-core"], { stdio: "inherit" });
}
