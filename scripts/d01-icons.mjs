// Reuse the POS vector at each native size.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import identity from "./d01-identity.json" with { type: "json" };

const sharp = createRequire(new URL("../apps/api/package.json", import.meta.url))("sharp");
const root = new URL("../apps/", import.meta.url);
const svg = readFileSync(new URL("web-pos/public/favicon.svg", root), "utf8");
const foreground = svg.replace(/<rect [^>]*\/>/, "").replace('viewBox="0 0 32 32"', 'viewBox="-3 -3 38 38"');
assert(svg.includes(identity.brandColor) && foreground.includes("<path") &&
  !foreground.includes("<rect") && foreground.includes("-3 -3 38 38"));
const render = (vector, size) => sharp(Buffer.from(vector), { density: 2304 })
  .resize(size, size).png().toBuffer();
function save(file, bytes) {
  const path = fileURLToPath(new URL(file, root));
  if (process.argv.includes("--check")) {
    assert(readFileSync(path).equals(bytes), "Stale brand asset " + file);
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
}
save("mobile/assets/ezpos.png", await render(svg, 1024));
save("mobile/assets/ezpos-foreground.png", await render(foreground, 1024));

// ICONDIR and one ICONDIRENTRY per PNG, including high-DPI taskbar sizes.
const sizes = [16, 20, 24, 32, 40, 48, 64, 128, 256];
const images = await Promise.all(sizes.map(size => render(svg, size)));
const directory = Buffer.alloc(6 + images.length * 16);
directory.writeUInt16LE(1, 2);
directory.writeUInt16LE(images.length, 4);
let offset = directory.length;
for (const [i, image] of images.entries()) {
  const at = 6 + i * 16;
  directory[at] = directory[at + 1] = sizes[i] % 256;
  directory.writeUInt16LE(1, at + 4);
  directory.writeUInt16LE(32, at + 6);
  directory.writeUInt32LE(image.length, at + 8);
  directory.writeUInt32LE(offset, at + 12);
  offset += image.length;
}
save("desktop/resources/ezpos.ico", Buffer.concat([directory, ...images]));
