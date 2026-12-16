import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import type { DbTransaction } from "../purchases/purchase.types.js";
import { unrestrictedBatchQuantity } from "../inventory/batchAvailability.js";
import { batchSaleEligible, expiryPolicyField } from "../inventory/batchExpiry.js";

// Use the sale engine's business-calendar, recall and quarantine checks.
export async function choices(s: {businessId:number;locationId:number}, variant:number, kind:"serial"|"batch", q:string, after:number,
  exact?:{batchId?:number|undefined;serialNumbers?:string[]|undefined}, executor:DbTransaction|typeof db=db) {
  const b=s.businessId;
  const free=unrestrictedBatchQuantity(b,sql`lot.id`,sql`lot.manufacturer_lot_id`,sql`lot.quantity_remaining`);
  const serial=kind==="serial";
  const code=serial?sql`sn.serial_number`:sql`lot.batch_number`;
  const rowId=serial?sql`sn.id`:sql`lot.id`;
  const filter=exact ? serial
    ? sql`sn.serial_number IN (${sql.join(exact.serialNumbers!.map(n=>sql`${n}`),sql`,`)})`
    : sql`lot.id=${exact.batchId}`
    : sql`${rowId}>${after} AND strpos(lower(${code}),lower(${q}))>0`;
  return (await executor.execute(sql`SELECT ${rowId} AS id,${code} AS code,lot.id AS "batchId",
    lot.batch_number AS batch,lot.expiry_date::text AS expiry,${free} AS available
    FROM inventory_batches lot
    JOIN product_variants v ON v.id=lot.variant_id AND v.business_id=lot.business_id AND v.status='active'
    JOIN products p ON p.id=v.product_id AND p.business_id=v.business_id AND p.status='active' AND p.tracking_type=${kind}
    ${serial?sql`JOIN serial_numbers sn ON sn.business_id=lot.business_id AND sn.location_id=lot.location_id
      AND sn.variant_id=lot.variant_id AND sn.batch_id=lot.id AND sn.status='in_stock'`:sql``}
    WHERE lot.business_id=${b} AND lot.location_id=${s.locationId} AND lot.variant_id=${variant}
      AND ${expiryPolicyField(b,variant,"require_exact_batch")} IS NOT TRUE
      AND ${batchSaleEligible(b,variant,sql`lot.expiry_date`)} AND (${free})>=1 AND ${filter}
    ORDER BY ${rowId} LIMIT ${exact?100:21}`)).rows;
}
