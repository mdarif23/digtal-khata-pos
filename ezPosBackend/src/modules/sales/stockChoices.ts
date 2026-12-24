import { heldBatchUnits, serialNotHeld } from "./verifiedSelections.js";
import { BadRequestError, ConflictError } from "../../utils/handleError.js";
import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import type { Tx } from "../../services/audit.js";
import { unrestrictedBatchQuantity } from "../inventory/batchAvailability.js";
import { batchSaleEligible, businessExpiryDateSql, expiryPolicyField } from "../inventory/batchExpiry.js";

export interface StockScope {
  businessId: number;
  locationId: number;
}

export interface StockSelection {
  variantId: number;
  quantity: number;
  batchId?: number | null | undefined;
  batchScan?: string | undefined;
  serialNumbers?: string[] | undefined;
}

type ExactChoice = {
  batchId?: number | undefined;
  batchScan?: string | undefined;
  serialNumbers?: string[] | undefined;
};

// Use the sale engine's business-calendar, recall and quarantine checks.
export async function choices(
  s: StockScope,
  variant: number,
  kind: "serial" | "batch",
  q: string,
  after: number,
  exact?: ExactChoice,
  executor: Tx | typeof db = db,
) {
  const b=s.businessId;
  const eligible=unrestrictedBatchQuantity(b,sql`lot.id`,sql`lot.manufacturer_lot_id`,sql`lot.quantity_remaining`);
  const serial=kind==="serial";
  const free=serial ? eligible : sql`(${eligible}) - ${heldBatchUnits(b,s.locationId,variant,sql`lot.id`)}`;
  const code=serial?sql`sn.serial_number`:sql`lot.batch_number`;
  const rowId=serial?sql`sn.id`:sql`lot.id`;
  const scanned=!serial && !exact && /^EZB:(\d{1,10}):([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i.exec(q);
  if(!serial && !exact && /^EZB:/i.test(q) && (!scanned || Number(scanned[1])>2147483647)) return [];
  const scan=scanned ? scanned[2]!.toLowerCase() : exact?.batchScan;
  // Keyset pagination must use the same FEFO order as the picker. Do not
  // reveal a restricted lot or its scan code from an ordinary text search.
  const cursor=!after ? sql`true` : serial ? sql`sn.id>${after}` :
    sql`(coalesce(lot.expiry_date,'infinity'::date),lot.id)>
       (SELECT coalesce(prev.expiry_date,'infinity'::date),prev.id FROM inventory_batches prev
        WHERE prev.business_id=${b} AND prev.location_id=${s.locationId} AND prev.variant_id=${variant} AND prev.id=${after})`;
  const filter=exact ? serial
    ? sql`sn.serial_number IN (${sql.join(exact.serialNumbers!.map(n=>sql`${n}`),sql`,`)})`
    : sql`lot.id=${exact.batchId}`
    : scanned ? sql`lot.id=${Number(scanned[1])}` : sql`${cursor} AND strpos(lower(${code}),lower(${q}))>0`;
  const evidence=scan ? sql`lot.scan_code=${scan}::uuid` :
    sql`${expiryPolicyField(b,variant,"require_exact_batch")} IS NOT TRUE`;
  return (await executor.execute(sql`SELECT ${rowId} AS id,${code} AS code,lot.id AS "batchId",
    lot.batch_number AS batch,lot.expiry_date::text AS expiry,${free} AS available,
    (lot.expiry_date IS NOT NULL AND lot.expiry_date - ${businessExpiryDateSql(b)} <=
       coalesce((SELECT expiry_warning_days FROM pos_settings WHERE business_id=${b}),7)) AS "expiringSoon"
    FROM inventory_batches lot
    JOIN product_variants v ON v.id=lot.variant_id AND v.business_id=lot.business_id AND v.status='active'
    JOIN products p ON p.id=v.product_id AND p.business_id=v.business_id AND p.status='active' AND p.tracking_type=${kind}
    ${serial?sql`JOIN serial_numbers sn ON sn.business_id=lot.business_id AND sn.location_id=lot.location_id
      AND sn.variant_id=lot.variant_id AND sn.batch_id=lot.id AND sn.status='in_stock'`:sql``}
    WHERE ${serial ? serialNotHeld(b,s.locationId,variant,sql`sn.serial_number`) : sql`true`}
      AND lot.business_id=${b} AND lot.location_id=${s.locationId} AND lot.variant_id=${variant}
      AND ${evidence}
      AND ${batchSaleEligible(b,variant,sql`lot.expiry_date`)} AND (${free})>=1 AND ${filter}
    ORDER BY ${serial?sql`sn.id`:sql`lot.expiry_date ASC NULLS LAST,lot.id`} LIMIT ${exact?100:21}`)).rows
    .map((row):Record<string,unknown>=>scanned ? {...row,batchScan:scan} : row);
}

export async function checkSelectedStock(
  tx: Tx,
  businessId: number,
  locationId: number,
  item: StockSelection,
) {
  const kind=item.batchId ? "batch" : "serial";
  const rows=await choices({businessId,locationId},item.variantId,kind,"",0,
    {batchId:item.batchId??undefined,batchScan:item.batchScan,serialNumbers:item.serialNumbers},tx);
  if (rows.length !== (kind==="batch"?1:item.quantity) ||
      rows.some(r=>Number(r.available)<(kind==="batch"?item.quantity:rows.filter(i=>i.batchId===r.batchId).length)))
    throw new ConflictError("Selected stock changed. Refresh the batch or serial numbers.");
}

// A hold does not reserve stock. Resolve identifiers again at each handoff.
export async function resolveSelection(
  scope: StockScope,
  line: ExactChoice & { variantId: number; quantity: number; conversionFactor?: number | undefined },
  kind: unknown,
  tx: Tx,
) {
  if(kind==="none" && !line.batchId && !line.serialNumbers) return {};
  const pieces=line.quantity*(line.conversionFactor??1);
  if(!Number.isInteger(line.quantity) || !Number.isSafeInteger(pieces) || !(
    kind==="batch" && line.batchId && !line.serialNumbers ||
    kind==="serial" && !line.batchId && line.serialNumbers?.length===pieces &&
    new Set(line.serialNumbers).size===pieces
  )) throw new BadRequestError("Choose the exact batch or distinct serial numbers.");
  const rows=await choices(scope,line.variantId,kind,"",0,line,tx);
  if(rows.length!==(line.serialNumbers?.length??1) ||
    rows.some(r=>Number(r.available)<(kind==="batch"?pieces:rows.filter(x=>x.batchId===r.batchId).length)))
    throw new ConflictError("Selected stock is unavailable. Check the batch or serial numbers.");
  return kind==="batch"?{batch:String(rows[0]!.batch)}:{};
}
