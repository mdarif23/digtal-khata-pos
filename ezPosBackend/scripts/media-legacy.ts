import "dotenv/config";
import { pool, db } from "../src/db/schema/index.js";
import {
  editGallery,
  saveGallery,
} from "../src/modules/productImages/gallery.js";
import { downloadImage } from "../src/modules/productImages/process.js";
import { ingest } from "../src/modules/productImages/assets.js";
import { env } from "../src/config/env.js";

async function run() {
  const b = Number(process.argv[2]);
  if (!Number.isSafeInteger(b) || b < 1) throw Error("Specify a business ID");
  const apply = process.argv.includes("--import-https");
  const actor = Number(process.env.MEDIA_OPERATOR_ID);
  if (apply && (!actor || !Number.isSafeInteger(actor)))
    throw Error("Specify MEDIA_OPERATOR_ID");
  let cursor = 0,
    processed = 0,
    failed = 0;
  while (true) {
    const page = await pool.query(
      "select distinct p.id,p.media_revision from media_links l join products p on p.id=l.product_id where l.business_id=$1 and l.asset_id is null and p.id>$2 order by p.id limit 50",
      [b, cursor],
    );
    if (!page.rowCount) break;
    for (const product of page.rows) {
      cursor = product.id;
      const draft = await editGallery(b, cursor, product.media_revision);
      let changed = false;
      for (const item of draft.items.filter((i) =>
        i.id.startsWith("legacy-"),
      )) {
        const link = { product: cursor, scope: item.scope, old: item.id };
        const https = item.preview?.startsWith("https://");
        if (!apply || !https) {
          console.log(
            JSON.stringify({
              ...link,
              status: https ? "eligible" : "manual review",
            }),
          );
          continue;
        }
        try {
          const data = await downloadImage(
            item.preview!,
            env.mediaMaxUploadMb * 1048576,
          );
          const id = await ingest(b, actor, data, "Legacy photo");
          if (draft.items.some((i) => i.id === id && i.scope === item.scope))
            throw Error("Duplicate");
          item.id = id;
          changed = true;
          console.log(JSON.stringify({ ...link, staged: id }));
        } catch {
          console.log(JSON.stringify({ ...link, status: "retained" }));
          failed++;
        }
      }
      if (changed) {
        try {
          await db.transaction((tx) => saveGallery(tx, b, cursor, draft));
          processed++;
          console.log(JSON.stringify({ product: cursor, status: "committed" }));
        } catch {
          failed++;
          console.log(
            JSON.stringify({ product: cursor, status: "rolled back" }),
          );
        }
      }
    }
  }
  console.log(JSON.stringify({ processed, failed }));
  if (failed) process.exitCode = 1;
}
run().finally(() => pool.end());
