// Explicit manifests prevent accidental inclusion of keys, installed packages or caches.
import fs from "node:fs/promises";
import JSZip from "jszip";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import assert from "node:assert/strict";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const files = {
  "nextjs-storefront": [
    "package.json",
    "package-lock.json",
    "tsconfig.json",
    "next.config.mjs",
    ".env.example",
    "app/page.tsx",
    "app/cart.tsx",
    "app/layout.tsx",
    "app/style.css",
    "app/sandbox.ts",
    "app/api/checkout/route.ts",
  ],
  "php-storefront": ["composer.json", "composer.lock", "checkout.php"],
};
for (const [name, paths] of Object.entries(files)) {
  const archive = new JSZip();
  const file = join(root, "apps/website/public", name + ".zip");
  for (const path of ["README.md", ".gitignore", ...paths]) {
    const data = (
      await fs.readFile(join(root, "examples", name, path), "utf8")
    ).replaceAll("\r\n", "\n");
    assert.doesNotMatch(data, /ezpos_sk_[0-9a-f]{48}/);
    archive.file(name + "/" + path, data, {
      createFolders: false,
      date: new Date("2026-01-01T00:00:00Z"),
    });
  }
  const bytes = await archive.generateAsync({
    type: "nodebuffer",
    compression: "DEFLATE",
  });
  if (process.argv.includes("--check")) {
    assert.ok(
      (await fs.readFile(file)).equals(bytes),
      name + " download is stale",
    );
  } else await fs.writeFile(file, bytes);
  console.log(name, bytes.length, "bytes");
}
