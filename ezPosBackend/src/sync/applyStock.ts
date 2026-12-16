import { backlog } from "./backlog.js";
import { env } from "../config/env.js";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { pool } from "../db/schema/index.js";
import { transaction } from "../store/enrollment.js";
import { sha256OfJson } from "../utils/canonicalJson.js";
import { catalog,keys,stream,type Row,type Scope,type Page,type Manifest,type Table,type Change,type PageRequest } from "./stockFeed.js";

type Write = (table:string,columns:string[],rows:Row[],c:PoolClient)=>Promise<number>;
type Customers = (c:PoolClient,business:number,rows:Row[])=>Promise<void>;
const tables=Object.keys(catalog) as Table[];
const scopeWhere="business_id=$1 AND location_id=$2 AND generation=$3 AND stream=$4";

export function verifyPage(scope:Scope,request:PageRequest,page:Page,expected?:Manifest) {
  const m=page.manifest;
  if (m.businessId!==scope.businessId || m.locationId!==scope.locationId || m.generation!==scope.generation ||
      m.stream!==stream || m.requestId!==request.requestId || m.cursor!==request.cursor || m.repair!==request.repair ||
      !Number.isSafeInteger(m.revision) || m.revision<=m.cursor || !Number.isSafeInteger(m.count) || m.count<0 ||
      !Array.isArray(m.hashes) || !m.hashes.length || !m.hashes.every(h=>typeof h==="string" && /^[a-f0-9]{64}$/.test(h)) || !Array.isArray(page.contents) || m.hashes[request.page]!==sha256OfJson(page.contents) ||
      (expected && sha256OfJson(expected)!==sha256OfJson(m))) throw new Error("Stock page verification failed.");
  for (const {table,row} of page.contents) {
    if ((table!=="effects" && !tables.includes(table)) ||
        (table!=="product_taxes" && row.business_id!==scope.businessId) ||
        (row.location_id!=null && row.location_id!==scope.locationId) ||
        ((table==="effects" || catalog[table]==="local") && row.location_id!==scope.locationId))
      throw new Error("Invalid stock assignment.");
  }
}

async function removeRow(c:PoolClient,table:Table,row:Row) {
  const columns=keys(table);
  let condition=columns.map((k,i)=>k+"=$"+(i+1)).join(" AND ");
  const values=columns.map(k=>row[k]);
  if (table==="product_taxes") {
    condition+=" AND product_id IN (SELECT id FROM products WHERE business_id=$"+values.push(row.business_id)+")";
  } else {
    condition+=" AND business_id=$"+values.push(row.business_id);
    if (catalog[table]==="local") condition+=" AND location_id=$"+values.push(row.location_id);
    if (catalog[table]==="branch") condition+=" AND location_id IS NOT DISTINCT FROM $"+values.push(row.location_id);
  }
  // Keep historical references. Removed variants cannot be checked out.
  if (table==="customers" || table==="sold_serials") return;
  if (table==="balances") {
    if (Number(row.assigned)>0) throw new Error("Reconcile removed stock first.");
    await c.query("DELETE FROM stock_baseline WHERE "+condition,values);
    return;
  }
  const command=table==="products" || table==="product_variants" ? "UPDATE "+table+" SET status='inactive'"
    : table==="inventory_batches" ? "UPDATE inventory_batches SET quantity_remaining=0"
    : "DELETE FROM "+table;
  await c.query(command+" WHERE "+condition,values);
}

async function reconcile(c:PoolClient,m:Manifest,changes:Change[]) {
  const pair=[m.businessId,m.locationId];
  const effects=changes.filter(x=>x.table==="effects").map(x=>x.row);
  await c.query(`INSERT INTO confirmed_effects
    SELECT source_id,business_id,location_id,variant_id,sale_uuid,delta,$2
    FROM jsonb_populate_recordset(NULL::confirmed_effects,$1) ON CONFLICT(source_id) DO NOTHING`,
    [JSON.stringify(effects),m.revision]);
  // Never mark a local debit as included just because the sale was uploaded.
  // The cloud must report the same net base-unit change per item and sale UUID.
  const mismatch=await c.query(`SELECT 1 FROM stock_effects e WHERE revision IS NULL AND business_id=$1 AND location_id=$2
    GROUP BY sale_uuid,variant_id HAVING sale_uuid IS NULL OR abs(sum(delta)-coalesce((
      SELECT sum(x.delta) FROM confirmed_effects x WHERE x.sale_uuid=e.sale_uuid AND x.variant_id=e.variant_id
      AND x.business_id=$1 AND x.location_id=$2),0))>1e-8 LIMIT 1`,pair);
  if (mismatch.rowCount) throw new Error("Pending stock effect differs from the cloud receipt.");
  await c.query("UPDATE stock_effects SET revision=$3 WHERE revision IS NULL AND business_id=$1 AND location_id=$2",[...pair,m.revision]);
  const balances=changes.filter(x=>x.table==="balances" && !x.remove).map(x=>x.row);
  const args=[JSON.stringify(balances),m.generation];
  const incoming="SELECT * FROM jsonb_populate_recordset(NULL::stock_baseline,$1)";
  if (m.cursor && !m.repair) {
    const gap=await c.query(`WITH next AS (${incoming}), movements AS (
        SELECT variant_id,sum(delta) delta FROM confirmed_effects WHERE revision=$2 AND business_id=$3 AND location_id=$4 GROUP BY variant_id)
      SELECT 1 FROM next n LEFT JOIN stock_baseline b USING(business_id,location_id,variant_id)
        LEFT JOIN movements e ON e.variant_id=n.variant_id
      WHERE abs(n.physical-coalesce(b.physical,0)-coalesce(e.delta,0))>1e-8 LIMIT 1`,[args[0],m.revision,...pair]);
    if (gap.rowCount) throw new Error("Check the missing inventory movement.");
  }
  await c.query(`INSERT INTO stock_baseline ${incoming}
    ON CONFLICT(business_id,location_id,variant_id) DO UPDATE SET physical=excluded.physical,assigned=excluded.assigned`,[args[0]]);
  await c.query(`INSERT INTO store_budget(business_id,location_id,variant_id,generation,remaining)
    SELECT business_id,location_id,variant_id,$2,assigned FROM (${incoming}) n
    ON CONFLICT(business_id,location_id,variant_id) DO ${m.repair?"UPDATE SET remaining=excluded.remaining,generation=excluded.generation":"NOTHING"}`,args);
  await c.query(`INSERT INTO inventory_stock(business_id,location_id,variant_id,quantity,reserved_quantity)
    SELECT business_id,location_id,variant_id,assigned,0 FROM (${incoming}) n
    ON CONFLICT(business_id,variant_id,location_id) DO ${m.repair?"UPDATE SET quantity=excluded.quantity":"NOTHING"}`,[args[0]]);
  const drift=await c.query(`SELECT 1 FROM store_budget g LEFT JOIN store_stock_position p USING(business_id,location_id,variant_id)
    LEFT JOIN inventory_stock s USING(business_id,location_id,variant_id)
    WHERE g.business_id=$1 AND g.location_id=$2 AND (g.generation<>$3 OR
      (p.assigned IS NULL AND g.remaining<>0) OR g.remaining<>p.assigned OR
      abs(g.remaining-p.available_before_holds)>1e-8 OR abs(g.remaining-coalesce(s.quantity,0))>1e-8) LIMIT 1`,
    [...pair,m.generation]);
  if (drift.rowCount) throw new Error("Store balance mismatch. Review stock before selling.");
}

async function apply(c:PoolClient,m:Manifest,changes:Change[],write:Write,customers:Customers) {
  await c.query("SET LOCAL ezpos.applying_stock='on'");
  for (const table of [...tables].reverse()) {
    for (const change of changes) if (change.remove && change.table===table) await removeRow(c,table,change.row);
  }
  for (const table of tables) {
    const rows=changes.filter(x=>x.table===table && !x.remove).map(x=>x.row);
    if (!rows.length || table==="balances") continue;
    if (table==="sold_serials") {
      // A sale is a restriction only. Never import a cloud sale ID or make a
      // returned/removed serial sellable without a new allocation.
      await c.query(`UPDATE serial_numbers s SET status='sold'
        FROM jsonb_to_recordset($1) x(variant_id integer,serial_number text)
        WHERE s.business_id=$2 AND s.location_id=$3 AND s.variant_id=x.variant_id
          AND s.serial_number=x.serial_number AND s.status IN ('in_stock','quarantined')`,
        [JSON.stringify(rows),m.businessId,m.locationId]);
      continue;
    }
    if (table==="customers") {
      await customers(c,m.businessId,rows.map(row=>({...row,businessId:row.business_id,clientUuid:row.client_uuid})));
      continue;
    }
    if (table==="price_list_assignments") {
      for (const row of rows) if (row.customer_id!=null) {
        const id=await c.query("SELECT local_id FROM sync_id_map WHERE business_id=$1 AND kind='customer' AND remote_id=$2",
          [m.businessId,row.customer_id]);
        if (!id.rowCount) throw new Error("Unresolved price list customer.");
        row.customer_id=id.rows[0].local_id;
      }
    }
    if (table==="inventory_batches" && !m.repair) {
      // A normal pull may restrict a cost layer but never replenish a sold one.
      const existing=await c.query("SELECT id,quantity_remaining FROM inventory_batches WHERE id=ANY($1::int[])",[rows.map(r=>r.id)]);
      const byId=new Map(existing.rows.map(x=>[x.id,x.quantity_remaining]));
      for (const row of rows) if (byId.has(row.id)) row.quantity_remaining=Math.min(Number(row.quantity_remaining),byId.get(row.id));
    }
    await write(table,keys(table),rows,c);
  }
  await c.query(`UPDATE serial_numbers SET status='quarantined' WHERE business_id=$1 AND location_id=$2 AND status='in_stock'`,
    [m.businessId,m.locationId]);
  await reconcile(c,m,changes);
}

export async function pullRevision(scope:Scope,fetchPage:(request:PageRequest)=>Promise<Page>,write:Write,customers:Customers) {
  if (env.stockRefreshPaused) return false;
  const args=[scope.businessId,scope.locationId,scope.generation,stream];
  const pair=args.slice(0,2);
  const start=await transaction(async c=>{
    await c.query("SELECT pg_advisory_xact_lock(244,1)");
    const state = await backlog(c, scope.businessId, scope.locationId);
    if (state.blocked) return;
    await c.query("INSERT INTO store_revision(business_id,location_id,generation,stream) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",args);
    const {rows:[cursor]}=await c.query("SELECT * FROM store_revision WHERE "+scopeWhere,args);
    let {rows:[stage]}=await c.query("SELECT * FROM stock_stage WHERE "+scopeWhere,args);
    const base={cursor:Number(cursor.revision),repair:cursor.repair as boolean};
    let next=0;
    if (stage?.manifest && state.seq===stage.local_seq) {
      const m:Manifest=stage.manifest;
      const saved=await c.query("SELECT * FROM stock_pages WHERE business_id=$1 AND location_id=$2 ORDER BY page",pair);
      for (const p of saved.rows) {
        if (p.page!==next || Number(p.revision)!==m.revision) break;
        try {
          verifyPage(scope,{...base,requestId:stage.request_id,page:next},{manifest:m,contents:p.contents});
        } catch { break; }
        next++;
      }
      // Reuse only a verified prefix. A corrupt first page or manifest must
      // never strand the shop on an unusable request ID.
      if (!next) stage=undefined;
      else await c.query(`DELETE FROM stock_pages WHERE business_id=$1 AND location_id=$2
        AND (revision<>$3 OR page>=$4 OR page<0)`,[...pair,m.revision,next]);
    }
    if (!stage || state.seq!==stage.local_seq || !stage.manifest) {
      next=0;
      await c.query("DELETE FROM stock_stage WHERE business_id=$1 AND location_id=$2",pair);
      await c.query("DELETE FROM stock_pages WHERE business_id=$1 AND location_id=$2",pair);
      const {rows}=await c.query("INSERT INTO stock_stage VALUES($1,$2,$3,$4,$5,$6,NULL) RETURNING *",[...args,randomUUID(),state.seq]);
      stage=rows[0];
    }
    return {stage,request:{...base,page:next,requestId:stage.request_id as string}};
  });
  if (!start) return false;
  const {stage,request}=start;
  const discard=()=>pool.query("DELETE FROM stock_stage WHERE "+scopeWhere+" AND request_id=$5",[...args,request.requestId]);
  let manifest:Manifest|undefined=stage.manifest;
  while (!manifest || request.page<manifest.hashes.length) {
    const page=await fetchPage({...request}).catch(async (error:unknown)=>{
      if ((error as {status?:number})?.status===409) await discard();
      throw error;
    });
    try { verifyPage(scope,request,page,manifest); }
    catch(error) { await discard(); throw error; }
    manifest=page.manifest;
    await transaction(async c=>{
      const ok=await c.query("UPDATE stock_stage SET manifest=$6 WHERE "+scopeWhere+" AND request_id=$5",[...args,request.requestId,page.manifest]);
      if (!ok.rowCount) throw new Error("Store revision changed during download.");
      await c.query("INSERT INTO stock_pages VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
        [...pair,page.manifest.revision,request.page,JSON.stringify(page.contents)]);
    });
    request.page++;
  }
  const m=manifest;
  const pages=await pool.query("SELECT page,contents FROM stock_pages WHERE business_id=$1 AND location_id=$2 AND revision=$3 ORDER BY page",[...pair,m.revision]);
  const changes:Change[]=[];
  for (const [i,page] of pages.rows.entries()) {
    if(page.page!==i) throw new Error("Missing stock page.");
    verifyPage(scope,{...request,page:i},{manifest:m,contents:page.contents});
    changes.push(...page.contents);
  }
  const seen=new Set<string>();
  for (const change of changes) {
    const fields=change.table==="effects" ? ["source_id"] : keys(change.table);
    const values=fields.map(field=>change.row[field]);
    const key=JSON.stringify([change.table,...values]);
    if (values.some(v=>v==null) || seen.has(key)) {
      await discard();
      throw new Error("Missing or duplicate stock key.");
    }
    seen.add(key);
  }
  if (pages.rowCount!==m.hashes.length || changes.length!==m.count) {
    await discard();
    throw new Error("Incomplete stock revision.");
  }
  return transaction(async c=>{
    await c.query("SELECT pg_advisory_xact_lock(244,1)");
    // Checkout takes the shared advisory lock. Other stock writers take
    // implicit row-exclusive locks. Defer if busy, then recheck under lock.
    await c.query(`LOCK TABLE sales, sync_outbox, inventory_stock, inventory_batches,
      serial_numbers, store_budget, offline_allocations, stock_effects, store_delivery, cash_delivery
      IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
    const state = await backlog(c, scope.businessId, scope.locationId);
    const current=await c.query("SELECT 1 FROM store_revision WHERE "+scopeWhere+" AND revision=$5 AND repair=$6 FOR UPDATE",
      [...args,m.cursor,m.repair]);
    const active=await c.query("SELECT 1 FROM stock_stage WHERE "+scopeWhere+" AND request_id=$5 AND manifest=$6 FOR UPDATE",[...args,request.requestId,m]);
    if (!current.rowCount || !active.rowCount || state.blocked || state.seq!==stage.local_seq) return false;
    const runtime=await c.query("SELECT business_id,location_id,generation FROM store_runtime WHERE singleton AND profile='store' FOR SHARE");
    if (runtime.rowCount && (runtime.rows[0].business_id!==m.businessId || runtime.rows[0].location_id!==m.locationId ||
        runtime.rows[0].generation!==m.generation)) throw new Error("Store assignment changed during download.");
    if (m.repair && (await c.query(`SELECT 1 FROM offline_allocations WHERE business_id=$1 AND location_id=$2
      AND status='active' AND allocated_qty>consumed_qty LIMIT 1`,pair)).rowCount)
      throw new Error("Reconcile browser allowances before repair.");
    await apply(c,m,changes,write,customers);
    await c.query("UPDATE store_revision SET revision=$5,repair=false WHERE "+scopeWhere,[...args,m.revision]);
    await c.query("DELETE FROM stock_stage WHERE request_id=$1",[request.requestId]);
    await c.query("DELETE FROM stock_pages WHERE business_id=$1 AND location_id=$2",pair);
    await c.query(`INSERT INTO sync_state(stream,last_pull_at) VALUES ('stock',now()),('catalog',now()),('customers',now())
      ON CONFLICT(stream) DO UPDATE SET last_pull_at=now(),last_error=NULL`);
    return true;
  }).catch((error: unknown) => {
    if ((error as {code?: string})?.code === "55P03") return false;
    throw error;
  });
}
