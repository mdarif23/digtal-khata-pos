import type { PoolClient } from "pg";
import { z } from "zod";
import { transaction } from "../store/enrollment.js";
import type { SyncAgentContext } from "../middleware/syncAuth.js";
import { sha256OfJson } from "../utils/canonicalJson.js";

// Insertion order is FK order. Only these projections can cross the branch boundary.
export const catalog = {
  categories: "", brands: "", units: "", tax_rates: "branch",
  products: "", product_variants: "", product_unit_conversions: "",
  variant_barcode_aliases: "", product_taxes: "", bom_components: "",
  customer_groups: "", customers: "", customer_group_pricing: "",
  pricing_settings: "", pricing_rules: "", price_lists: "", price_list_rules: "",
  price_list_assignments: "branch", price_schedules: "branch",
  promotion_campaigns: "branch", pricing_promotions: "branch", promotion_customer_groups: "",
  inventory_expiry_policies: "", inventory_manufacturer_lots: "",
  inventory_batches: "local", sold_serials: "local", balances: "local",
} as const;
export type Table = keyof typeof catalog;
export type Row = Record<string,unknown>;
export type Scope = { businessId:number; locationId:number; generation:number };
export const stream = "stock-catalog-v1";
export const keys = (table:Table) => table==="product_taxes" ? ["product_id","tax_rate_id"]
  : table==="pricing_settings" ? ["business_id"] : table==="sold_serials" ? ["serial_number"] : table==="balances" ? ["variant_id"] : ["id"];
export const requestSchema = z.strictObject({
  requestId:z.string().uuid(), cursor:z.number().int().nonnegative(),
  page:z.number().int().nonnegative(), repair:z.boolean(),
});
export type PageRequest = z.infer<typeof requestSchema>;
export type Change = {table:Table|"effects"; row:Row; remove?:boolean};
type Image = Record<string,Change>;
export type Manifest = Scope & {stream:string; requestId:string; cursor:number; revision:number;
  count:number; hashes:string[]; repair:boolean};
export type Page = {manifest:Manifest; contents:Change[]};

async function projection(c:PoolClient, scope:Scope,serialStates:boolean) {
  const image:Image = {};
  for (const table of Object.keys(catalog) as Table[]) {
    const branch = catalog[table];
    let where = "t.business_id=$1";
    let from:string = table;
    let row = "to_jsonb(t)";
    if (branch==="branch") where+=" AND (t.location_id IS NULL OR t.location_id=$2)";
    if (branch==="local") where+=" AND t.location_id=$2";
    if (table==="product_taxes") where = "EXISTS(SELECT FROM products p WHERE p.id=t.product_id AND p.business_id=$1)";
    if (table==="variant_barcode_aliases") row+=" || jsonb_build_object('created_by',NULL)";
    if (table==="price_schedules") row+=" || jsonb_build_object('requested_by',NULL,'decided_by',NULL)";
    if (table==="pricing_promotions") row+=` || jsonb_build_object('campaign_id',
      (SELECT id FROM promotion_campaigns WHERE id=t.campaign_id AND business_id=$1 AND (location_id IS NULL OR location_id=$2)))`;
    if (table==="promotion_customer_groups") where+=` AND EXISTS(SELECT FROM pricing_promotions p
      WHERE p.id=t.promotion_id AND p.business_id=$1 AND (p.location_id IS NULL OR p.location_id=$2))`;
    if (table==="sold_serials") {
      if (!serialStates) continue;
      from="serial_numbers";
      where+=" AND t.status='sold'";
      row=`jsonb_build_object('business_id',t.business_id,'location_id',t.location_id,
        'variant_id',t.variant_id,'serial_number',t.serial_number)`;
    }
    if (table==="balances") {
      from="inventory_stock";
      row=`jsonb_build_object('business_id',t.business_id,'location_id',t.location_id,'variant_id',t.variant_id,
        'physical',coalesce(t.quantity,0)::numeric,'assigned',coalesce((SELECT remaining FROM store_budget b WHERE
          b.business_id=t.business_id AND b.location_id=t.location_id AND b.variant_id=t.variant_id AND b.generation=$3),0))`;
    }
    if (table==="inventory_batches") {
      // Preserve the stable lot, scan code and cost. Purchase/transfer parents belong
      // to the cloud. Send only unrestricted stock and no serial availability.
      row+=` || jsonb_build_object('purchase_item_id',NULL,'source_batch_id',NULL,'receiving_record_id',NULL,
        'quantity_remaining',CASE WHEN EXISTS(SELECT FROM inventory_lot_recalls r WHERE
          r.business_id=$1 AND r.lot_id=t.manufacturer_lot_id) THEN 0 ELSE greatest(0,t.quantity_remaining-
          coalesce((SELECT sum(q.open_quantity) FROM inventory_batch_quality_cases q
            WHERE q.business_id=$1 AND q.batch_id=t.id),0)) END)`;
      where+=" AND EXISTS(SELECT FROM store_budget b WHERE b.business_id=$1 AND b.location_id=$2 AND b.variant_id=t.variant_id AND b.generation=$3)";
    }
    const params = [scope.businessId,scope.locationId,scope.generation];
    const {rows} = await c.query(`SELECT ${row} AS data FROM ${from} t WHERE ${where}`,
      params.slice(0,table==="balances"||table==="inventory_batches"?3:branch||table==="promotion_customer_groups"?2:1));
    for (const {data} of rows) {
      const key = [table,...keys(table).map(k=>data[k])].join("/");
      image[key]={table,row:data};
    }
  }
  return image;
}

// Assign a revision only to visible committed effects. A transaction that began
// earlier but commits later remains unmarked and is picked up by the next cut.
export class StalePublication extends Error {}
export async function publishPage(agent:SyncAgentContext, request:PageRequest,serialStates=false):Promise<Page> {
  const {businessId,locationId,generation}=agent;
  if (!generation) throw new Error("Enroll the store before requesting revisions.");
  const scope={businessId,locationId,generation};
  const pair=[businessId,locationId];
  return transaction(async c=>{
    await c.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    const valid=await c.query(`SELECT 1 FROM pos_terminals WHERE business_id=$1 AND location_id=$2
      AND server_generation=$3 AND id=$4 AND status='active' AND is_sync_agent FOR SHARE`,[...pair,generation,agent.terminalId]);
    if (!valid.rowCount) throw new Error("Check the store generation.");
    await c.query(`INSERT INTO stock_publication(business_id,location_id,generation) VALUES($1,$2,$3)
      ON CONFLICT DO NOTHING`,[...pair,generation]);
    const {rows:[pub]}=await c.query("SELECT * FROM stock_publication WHERE business_id=$1 AND location_id=$2 FOR UPDATE",pair);
    if (pub.request_id===request.requestId && pub.generation===generation) {
      if (pub.manifest.cursor!==request.cursor || pub.manifest.repair!==request.repair) throw new Error("Changed request.");
      const page=await c.query("SELECT contents FROM stock_pages WHERE business_id=$1 AND location_id=$2 AND revision=$3 AND page=$4",
        [...pair,pub.revision,request.page]);
      if (!page.rowCount) throw new StalePublication("Unknown page.");
      return {manifest:pub.manifest,contents:page.rows[0].contents};
    }
    const ack=request.cursor===Number(pub.revision) && generation===pub.generation;
    if (request.page || (!ack && request.cursor!==0 && (generation!==pub.generation || request.cursor!==Number(pub.acknowledged))))
      throw new StalePublication("Stale inventory revision.");
    const previous:Image=request.cursor===0 ? {...pub.base,...pub.candidate}
      : ack ? pub.candidate ?? pub.base : pub.base;
    const revision=Number(pub.revision)+1;
    const candidate=await projection(c,scope,serialStates);
    // Preserve exactly the price and tax evidence sent with this revision.
    // Only pricing fields are archived here. No customer or operator records.
    const rules = Object.fromEntries(Object.entries(candidate).filter(([,change])=>
      ["product_variants","product_taxes","tax_rates","product_unit_conversions",
       "price_lists","price_list_rules","price_schedules"].includes(change.table))
      .map(([key,change])=>[key,change.row]));
    const digest=sha256OfJson(rules);
    await c.query("INSERT INTO receipt_policy VALUES($1,$2) ON CONFLICT DO NOTHING",[digest,rules]);
    await c.query("INSERT INTO receipt_revision VALUES($1,$2,$3,$4,$5)",[...pair,generation,revision,digest]);
    const changes:Change[]=[];
    for (const key of Object.keys(previous).sort()) {
      if (!candidate[key] && (serialStates || previous[key]!.table!=="sold_serials")) changes.push({...previous[key]!,remove:true});
    }
    for (const key of Object.keys(candidate).sort()) {
      if (!request.cursor || request.repair || !previous[key] || sha256OfJson(previous[key])!==sha256OfJson(candidate[key]))
        changes.push(candidate[key]!);
    }
    await c.query(`UPDATE stock_effects SET revision=$3 WHERE business_id=$1 AND location_id=$2 AND revision IS NULL`,
      [...pair,revision]);
    const effects=await c.query(`SELECT source_id,business_id,location_id,variant_id,delta,sale_uuid FROM stock_effects
      WHERE business_id=$1 AND location_id=$2 AND revision>$3 ORDER BY revision,source_id`,[...pair,request.cursor]);
    for (const row of effects.rows) changes.push({table:"effects",row});
    const pages:Change[][]=[[]];
    let bytes=0;
    for (const change of changes) {
      const size=Buffer.byteLength(JSON.stringify(change));
      if (pages.at(-1)!.length>=200 || (bytes && bytes+size>256*1024)) { pages.push([]); bytes=0; }
      pages.at(-1)!.push(change);
      bytes+=size;
    }
    const manifest:Manifest={...scope,stream,requestId:request.requestId,cursor:request.cursor,revision,
      repair:request.repair,count:changes.length,hashes:pages.map(sha256OfJson)};
    await c.query("DELETE FROM stock_pages WHERE business_id=$1 AND location_id=$2",pair);
    for (const [index,page] of pages.entries()) await c.query("INSERT INTO stock_pages VALUES($1,$2,$3,$4,$5)",
      [...pair,revision,index,JSON.stringify(page)]);
    await c.query(`UPDATE stock_publication SET generation=$3,revision=$4,acknowledged=$5,base=$6,
      candidate=$7,manifest=$8,request_id=$9 WHERE business_id=$1 AND location_id=$2`,
      [...pair,generation,revision,request.cursor,previous,candidate,manifest,request.requestId]);
    return {manifest,contents:pages[0]!};
  });
}
