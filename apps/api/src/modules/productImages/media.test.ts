import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { local, storage, type StorageProvider } from "./storage.js";
import { optimize, downloadImage } from "./process.js";
const data = Buffer.from("media contract");
async function contract(s: StorageProvider) {
  const base = "businesses/1/media/" + randomUUID() + "/";
  const a = base + "large.webp",
    b = base + "small.webp";
  await s.health();
  assert.equal(await s.exists(a), false);
  await s.put(a, data);
  try {
    assert.equal(await s.metadata(a), data.length);
    await s.copy(a, b);
    assert.deepEqual(await s.get(b), data);
    const chunks = [];
    for await (const chunk of await s.stream(a)) chunks.push(chunk);
    assert.deepEqual(Buffer.concat(chunks), data);
    assert.ok((await s.list()).keys.includes(a));
  } finally {
    await s.remove(a);
    await s.remove(b);
  }
  assert.equal(await s.exists(a), false);
}
test("local storage contract", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ezpos-media-"));
  try {
    const store = local(dir);
    await contract(store);
    assert.throws(() => store.get("../secret"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test(
  "isolated cloud contract",
  { skip: process.env.MEDIA_CONTRACT_TEST !== "1" },
  () => contract(storage()),
);
test("reject private, insecure and redirected protocol inputs", async () => {
  for (const url of [
    "https://127.0.0.1",
    "https://169.254.169.254",
    "https://[::1]",
    "https://10.0.0.1",
    "http://example.org",
    "file:///secret",
    "https://example.org:8443",
  ])
    await assert.rejects(downloadImage(url, 1024));
});
test("transparency, orientation, no upscaling, metadata and type rejection", async () => {
  const image = await sharp({
    create: { width: 600, height: 300, channels: 4, background: "#12345680" },
  })
    .png()
    .withMetadata({ orientation: 6 })
    .toBuffer();
  const out = await optimize(image, "image/png");
  assert.equal(out.width, 300);
  assert.equal(out.height, 600);
  const info = await sharp(out.files.thumbnail!).metadata();
  assert.equal(info.hasAlpha, true);
  assert.equal(info.height, 150);
  assert.equal(info.exif, undefined);
  await assert.rejects(optimize(image, "image/jpeg"));
  await assert.rejects(
    optimize(Buffer.from('<svg width="10" height="10"></svg>')),
  );
  await assert.rejects(optimize(Buffer.from("invalid")));
});
