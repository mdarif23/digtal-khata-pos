import { createReadStream } from "node:fs";
import {
  mkdir,
  readFile,
  writeFile,
  stat,
  unlink,
  readdir,
  copyFile,
} from "node:fs/promises";
import path from "node:path";
import { homedir } from "node:os";
import type { Readable } from "node:stream";
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
  CopyObjectCommand,
  HeadBucketCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { z } from "zod";
import { env } from "../../config/env.js";

const kind = z.enum(["local", "s3", "r2", "s3-compatible"]);
const profile = z.object({
  provider: kind,
  root: z.string().optional(),
  bucket: z.string().optional(),
  region: z.string().optional(),
  endpoint: z.string().url().optional(),
  accessKeyId: z.string().optional(),
  secretAccessKey: z.string().optional(),
});
export const location = z
  .string()
  .regex(/^[a-zA-Z0-9_-]+$/)
  .parse(process.env.MEDIA_LOCATION || "default");
const profiles: Record<string, z.infer<typeof profile>> = {
  [location]: profile.parse({
    provider: process.env.STORAGE_PROVIDER || "local",
    root: process.env.MEDIA_ROOT,
    bucket: env.s3Bucket,
    region:
      process.env.STORAGE_PROVIDER === "r2"
        ? process.env.S3_REGION || "auto"
        : env.s3Region,
    endpoint: process.env.S3_ENDPOINT || undefined,
    accessKeyId: env.s3AccessKeyId,
    secretAccessKey: env.s3SecretAccessKey,
  }),
  ...z
    .record(z.string(), profile)
    .parse(JSON.parse(process.env.MEDIA_OTHER_LOCATIONS || "{}")),
};
const base = z
  .string()
  .url()
  .parse(process.env.MEDIA_BASE_URL || env.backendUrl)
  .replace(/\/$/, "");
export const delivery = (id: string, size: string) =>
  base + "/api/media/public/" + id + "/" + size;
export const uploadInstruction = {
  method: "POST",
  path: "/api/media/upload",
  authentication: "bearer",
} as const;
export interface StorageProvider {
  provider: z.infer<typeof kind>;
  uploadInstruction: typeof uploadInstruction;
  delivery: typeof delivery;
  put(k: string, b: Buffer): Promise<void>;
  get(k: string): Promise<Buffer>;
  stream(k: string): Promise<Readable>;
  metadata(k: string): Promise<number>;
  exists(k: string): Promise<boolean>;
  remove(k: string): Promise<void>;
  copy(from: string, to: string): Promise<void>;
  list(cursor?: string): Promise<{ keys: string[]; next: string | undefined }>;
  health(): Promise<void>;
  download(k: string): Promise<string | null>;
}
function key(k: string) {
  if (
    !/^businesses\/\d+\/media\/[a-f0-9-]{36}\/(thumbnail|small|medium|large)\.webp$/.test(
      k,
    )
  )
    throw Error("Invalid media key");
  return k;
}
export function local(root: string): StorageProvider {
  const file = (k: string) => path.join(root, key(k));
  return {
    provider: "local",
    uploadInstruction,
    delivery,
    async put(k, b) {
      await mkdir(path.dirname(file(k)), { recursive: true });
      await writeFile(file(k), b);
    },
    get: (k) => readFile(file(k)),
    async stream(k) {
      return createReadStream(file(k));
    },
    async metadata(k) {
      return (await stat(file(k))).size;
    },
    async exists(k) {
      try {
        await this.metadata(k);
        return true;
      } catch (e: any) {
        if (e.code === "ENOENT") return false;
        throw e;
      }
    },
    async remove(k) {
      try {
        await unlink(file(k));
      } catch (e: any) {
        if (e.code !== "ENOENT") throw e;
      }
    },
    async copy(a, b) {
      await mkdir(path.dirname(file(b)), { recursive: true });
      await copyFile(file(a), file(b));
    },
    async list(cursor = "") {
      const keys = (await readdir(root, { recursive: true }))
        .map((k) => k.replaceAll("\\", "/"))
        .filter((k) => k.endsWith(".webp") && k > cursor)
        .sort()
        .slice(0, 500);
      return { keys, next: keys.length === 500 ? keys.at(-1) : undefined };
    },
    async health() {
      await mkdir(root, { recursive: true });
    },
    async download() {
      return null;
    },
  };
}
function cloud(c: z.infer<typeof profile>): StorageProvider {
  if (!c.bucket || (!c.endpoint && c.provider !== "s3"))
    throw Error("Missing bucket or endpoint");
  if (
    env.isProduction &&
    c.endpoint &&
    new URL(c.endpoint).protocol !== "https:"
  )
    throw Error("Production media requires HTTPS storage endpoints");
  if (Boolean(c.accessKeyId) !== Boolean(c.secretAccessKey))
    throw Error("Incomplete media credentials");
  const Bucket = c.bucket;
  const client = new S3Client({
    region: c.region || "auto",
    ...(c.endpoint ? { endpoint: c.endpoint, forcePathStyle: true } : {}),
    ...(c.accessKeyId && c.secretAccessKey
      ? {
          credentials: {
            accessKeyId: c.accessKeyId,
            secretAccessKey: c.secretAccessKey,
          },
        }
      : {}),
    requestHandler: { requestTimeout: 30000, connectionTimeout: 5000 },
  });
  const params = (k: string) => ({ Bucket, Key: key(k) });
  return {
    provider: c.provider,
    uploadInstruction,
    delivery,
    async put(k, Body) {
      await client.send(
        new PutObjectCommand({ ...params(k), Body, ContentType: "image/webp" }),
      );
    },
    async get(k) {
      return Buffer.from(
        await (
          await client.send(new GetObjectCommand(params(k)))
        ).Body!.transformToByteArray(),
      );
    },
    async stream(k) {
      return (await client.send(new GetObjectCommand(params(k))))
        .Body as Readable;
    },
    async metadata(k) {
      return (await client.send(new HeadObjectCommand(params(k))))
        .ContentLength!;
    },
    async exists(k) {
      try {
        await this.metadata(k);
        return true;
      } catch (e: any) {
        if (e.$metadata?.httpStatusCode === 404) return false;
        throw e;
      }
    },
    async remove(k) {
      await client.send(new DeleteObjectCommand(params(k)));
    },
    async copy(a, b) {
      await client.send(
        new CopyObjectCommand({
          ...params(b),
          CopySource: Bucket + "/" + key(a),
        }),
      );
    },
    async list(cursor) {
      const r = await client.send(
        new ListObjectsV2Command({
          Bucket,
          Prefix: "businesses/",
          ContinuationToken: cursor,
        }),
      );
      return {
        keys: (r.Contents || []).map((o) => o.Key!),
        next: r.NextContinuationToken,
      };
    },
    async health() {
      await client.send(new HeadBucketCommand({ Bucket }));
    },
    download: (k) =>
      getSignedUrl(client, new GetObjectCommand(params(k)), { expiresIn: 300 }),
  };
}
const cache = new Map<string, StorageProvider>();
export function storage(at = location, expected?: string) {
  const c = profiles[at];
  if (!c || !Object.hasOwn(profiles, at)) throw Error("Unknown media location");
  if (expected && expected !== c.provider)
    throw Error("Media location provider mismatch");
  if (!cache.has(at))
    cache.set(
      at,
      c.provider === "local"
        ? local(path.resolve(c.root || path.join(homedir(), ".ezpos", "media")))
        : cloud(c),
    );
  return cache.get(at)!;
}
