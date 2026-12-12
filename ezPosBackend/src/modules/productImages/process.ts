import sharp from "sharp";
import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import https from "node:https";
import ipaddr from "ipaddr.js";
import { z } from "zod";
import { BadRequestError } from "../../utils/handleError.js";

export const hash = (b: Buffer) => createHash("sha256").update(b).digest("hex");
export const sizes = { thumbnail: 150, small: 400, medium: 800, large: 1600 };
const quality = z.coerce
  .number()
  .int()
  .min(30)
  .max(100)
  .parse(process.env.MEDIA_QUALITY || 82);
const bad = (message: string) => new BadRequestError(message);
export async function optimize(input: Buffer, declared?: string) {
  const opts = { limitInputPixels: 32000000, failOn: "warning" as const };
  try {
    // Reject non-raster payloads before invoking native parsers.
    const prefix = input.subarray(0, 12);
    if (
      !prefix.subarray(0, 3).equals(Buffer.from([255, 216, 255])) &&
      !prefix.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) &&
      !(
        prefix.toString("ascii", 0, 4) === "RIFF" &&
        prefix.toString("ascii", 8) === "WEBP"
      ) &&
      prefix.toString("ascii", 4, 8) !== "ftyp"
    )
      throw Error();
    const info = await sharp(input, opts).metadata();
    const mime =
      info.format === "heif" && info.compression === "av1"
        ? "image/avif"
        : "image/" + info.format;
    if (
      !["image/jpeg", "image/png", "image/webp", "image/avif"].includes(mime) ||
      (declared && mime !== declared) ||
      (info.pages ?? 1) > 1 ||
      Math.max(info.width, info.height) > 16000
    )
      throw Error();
    const files: Record<string, Buffer> = {};
    for (const [name, width] of Object.entries(sizes)) {
      files[name] = await sharp(input, opts)
        .rotate()
        .resize({
          width,
          height: width,
          fit: "inside",
          withoutEnlargement: true,
        })
        .webp({ quality })
        .timeout({ seconds: 10 })
        .toBuffer();
    }
    const { width, height } = await sharp(files.large!).metadata();
    return { files, width, height, mime };
  } catch {
    throw bad(
      "Use a valid single JPEG, PNG, WebP or AVIF image up to 32 megapixels with a matching file type.",
    );
  }
}
export async function downloadImage(raw: string, max: number) {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw bad("Enter a valid HTTPS image URL.");
  }
  if (
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    url.hostname.includes(":")
  )
    throw bad("Only public HTTPS images are allowed.");
  const signal = AbortSignal.timeout(12000);
  try {
    const addresses = await Promise.race([
      lookup(url.hostname, { all: true, family: 4 }),
      new Promise<never>((_, reject) =>
        signal.addEventListener("abort", () => reject(Error()), { once: true }),
      ),
    ]);
    if (
      !addresses.length ||
      addresses.some(
        ({ address }) =>
          ipaddr.parse(address).range() !== "unicast" ||
          address === "168.63.129.16",
      )
    )
      throw Error();
    return await new Promise<Buffer>((resolve, reject) => {
      const request = https.get(
        url,
        {
          agent: false,
          signal,
          family: 4,
          lookup: (_host, _options, cb) => cb(null, addresses[0]!.address, 4),
        },
        (res) => {
          res.on("error", reject);
          if (
            res.statusCode !== 200 ||
            Number(res.headers["content-length"]) > max
          ) {
            res.destroy();
            reject(Error());
            return;
          }
          const chunks: Buffer[] = [];
          let n = 0;
          res.on("data", (chunk: Buffer) => {
            n += chunk.length;
            if (n > max) {
              res.destroy();
              reject(Error());
            } else chunks.push(chunk);
          });
          res.on("end", () => resolve(Buffer.concat(chunks)));
        },
      );
      request.on("error", reject);
    });
  } catch {
    throw bad(
      "Import failed. Use a direct public HTTPS link within the size limit. Redirects are blocked.",
    );
  }
}
