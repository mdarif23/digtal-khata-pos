import "dotenv/config";
import { pool } from "../src/db/schema/index.js";
import { storage } from "../src/modules/productImages/storage.js";
import { hash } from "../src/modules/productImages/process.js";
import {
  objectKey,
  type Manifest,
} from "../src/modules/productImages/assets.js";

const [from, to] = process.argv.slice(2);
const apply = process.argv.includes("--apply");
const verify = process.argv.includes("--verify");
const report = (row: object) => console.log(JSON.stringify(row));
async function main() {
  if (!from || !to || from === to)
    throw Error(
      "Usage: tsx scripts/media-storage.ts SOURCE DESTINATION [--verify | --apply]",
    );
  const source = storage(from),
    target = storage(to);
  if (apply && verify) throw Error("Select one mode");
  if (apply) {
    await source.health();
    await target.health();
  }
  const totals = await pool.query(
    "select count(*) assets,coalesce(sum(bytes),0) bytes from media_assets where location=$1 and state='ready'",
    [from],
  );
  report({ from, to, apply, verify, ...totals.rows[0] });
  let cursor: string | null = null,
    failed = 0,
    done = 0;
  while (true) {
    type Asset = {
      id: string;
      business_id: number;
      provider: string;
      objects: Manifest;
      bytes: string;
    };
    const batch: import("pg").QueryResult<Asset> = await pool.query<Asset>(
      "select id,business_id,provider,objects,bytes from media_assets where location=$1 and state='ready' and ($2::uuid is null or id>$2) order by id limit 50",
      [from, cursor],
    );
    if (!batch.rowCount) break;
    for (const row of batch.rows) {
      cursor = row.id;
      if (!apply && !verify) {
        report({ id: row.id, bytes: row.bytes });
        continue;
      }
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          if (row.provider !== source.provider)
            throw Error("Configuration mismatch");
          for (const [name, meta] of Object.entries(row.objects)) {
            const key = objectKey(row.business_id, row.id, name);
            const valid = (data: Buffer) =>
              data.length === meta.bytes && hash(data) === meta.checksum;
            const data = await source.get(key);
            if (!valid(data)) throw Error("Source integrity error");
            if (apply) {
              if (!(await target.exists(key))) await target.put(key, data);
              if (!valid(await target.get(key)))
                throw Error("Destination integrity error");
            }
          }
          if (apply) {
            const result = await pool.query(
              "update media_assets set provider=$1,location=$2 where id=$3 and business_id=$4 and location=$5 and state='ready'",
              [target.provider, to, row.id, row.business_id, from],
            );
            if (!result.rowCount) throw Error("Concurrent change");
          }
          report({ id: row.id, done: ++done });
          break;
        } catch {
          if (attempt === 3) {
            report({ id: row.id, failed: ++failed });
            process.exitCode = 1;
          } else
            await new Promise((resolve) => setTimeout(resolve, attempt * 500));
        }
      }
    }
  }
  report({ done, failed });
}
main().finally(() => pool.end());
