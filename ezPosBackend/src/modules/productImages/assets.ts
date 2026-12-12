import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import {
  getEntitlements,
  assertWithinMediaQuota,
  getMediaStorageBytes,
} from "../../services/entitlements.js";
import { BadRequestError, ConflictError } from "../../utils/handleError.js";
import { location, storage } from "./storage.js";
import { limits } from "./gallery.js";
import { hash, optimize } from "./process.js";

export type Manifest = Record<string, { bytes: number; checksum: string }>;
export function objectKey(b: number, id: string, name: string) {
  return "businesses/" + b + "/media/" + id + "/" + name + ".webp";
}
let running = 0;
export async function ingest(
  b: number,
  user: number,
  input: Buffer,
  filename: string,
  declared?: string,
) {
  if (!Buffer.isBuffer(input) || !input.length)
    throw new BadRequestError("Select an image file.");
  if (running >= 4)
    throw new ConflictError("Image processor busy. Retry shortly.");
  running++;
  try {
    const max = limits(await getEntitlements(b)).file;
    if (input.length > max)
      throw new BadRequestError("Image exceeds your file size allowance.");
    const { files, width, height, mime } = await optimize(input, declared);
    const checksum = hash(input);
    const objects: Manifest = {};
    let bytes = 0;
    for (const [name, buf] of Object.entries(files)) {
      objects[name] = { bytes: buf.length, checksum: hash(buf) };
      bytes += buf.length;
    }
    const store = storage();
    const id = randomUUID();
    const existing = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(213,${b})`);
      const [duplicate] = (
        await tx.execute<{ id: string; state: string }>(
          sql`select id,state from media_assets where business_id=${b} and checksum=${checksum} and state in ('ready','processing') for share`,
        )
      ).rows;
      if (duplicate?.state === "processing")
        throw new ConflictError(
          "Already processing this image. Retry shortly.",
        );
      if (duplicate) return duplicate.id;
      assertWithinMediaQuota(
        await getEntitlements(b, tx),
        await getMediaStorageBytes(b, tx),
        bytes,
      );
      await tx.execute(sql`insert into media_assets(id,business_id,uploaded_by,filename,mime,width,height,original_bytes,bytes,objects,checksum,provider,location,state)
 values(${id},${b},${user},${filename.slice(0, 255)},${mime},${width},${height},${input.length},${bytes},${JSON.stringify(objects)},${checksum},${store.provider},${location},'processing')`);
      return null;
    });
    if (existing) return existing;
    try {
      for (const [name, buf] of Object.entries(files)) {
        const key = objectKey(b, id, name);
        await store.put(key, buf);
        if ((await store.metadata(key)) !== buf.length)
          throw Error("Incomplete image write");
      }
      const result = await db.execute(
        sql`update media_assets set state='ready' where id=${id} and state='processing'`,
      );
      if (!result.rowCount) throw Error("Expired media reservation");
      return id;
    } catch (e) {
      console.error("Media storage failed", id);
      await db.execute(
        sql`update media_assets set state='failed',delete_at=now() where id=${id} and state='processing'`,
      );
      throw e;
    }
  } finally {
    running--;
  }
}
export async function sweep() {
  await db.execute(
    sql`delete from media_upload_sessions where expires_at<=now()`,
  );
  const candidates = await db.execute<{
    id: string;
    business_id: number;
    location: string;
    provider: string;
    objects: Manifest;
  }>(sql`update media_assets set state='purging',delete_at=now()+interval '1 hour' where id in (
 select id from media_assets a where ((state in ('deleting','failed','purging') and delete_at<=now()) or (state='processing' and created_at<now()-interval '2 hours'))
 and not exists(select 1 from media_links where asset_id=a.id) order by created_at limit 100 for update skip locked) returning *`);
  for (const a of candidates.rows) {
    try {
      for (const name of Object.keys(a.objects))
        await storage(a.location, a.provider).remove(
          objectKey(a.business_id, a.id, name),
        );
      await db.execute(
        sql`delete from media_assets where id=${a.id} and state='purging'`,
      );
    } catch {
      console.error("Retry media cleanup later", a.id);
    }
  }
}
