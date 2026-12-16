import { backlog,deliveryQueues } from "./backlog.js";
import express from "express";
import type { Request, Response } from "express";
import { and, eq, isNull, sql } from "drizzle-orm";
import { requireTerminalContext } from "../middleware/terminalContext.js";
import { requireAuth } from "../middleware/auth.js";
import { requireBusinessContext, getBusinessId } from "../middleware/business.js";
import { sendSafeError } from "../utils/safeError.js";
import { db, pool } from "../db/schema/index.js";
import { sales } from "../db/schema/sales.js";
import { syncState } from "../db/schema/sync.js";
import { storeReady } from "../store/runtime.js";
import { env } from "../config/env.js";

/**
 * Local sync status (Phase 2) — what the shop's owner sees on the LAN
 * server: pending uploads, per-stream cursors, last push/pull, last error.
 * On a cloud deployment the sync agent never runs, so every counter reads
 * zero and the frontend hides the card.
 */
import {getLocationId,requireLocationAccess,getAssignedLocationScope} from "../middleware/location.js";
import {z} from "zod";
import {validateEvent} from "./protocol.js";
import {transaction} from "../store/enrollment.js";
import {callerHasPermission,requirePermission} from "../middleware/permissions.js";
import {recordAuditInTx} from "../services/audit.js";
import {storeIdentity} from "../store/runtime.js";
import {openCase,decideCase,signShift} from "./cases.js";
import {recoveryHealth,recoveryLookup} from "./managerRecovery.js";
import {requireFullAccess} from "../middleware/business.js";
import {onlineManager} from "../store/access.js";
const router = express.Router();
const scoped=[requireAuth,requireBusinessContext(),requireLocationAccess()] as const;
router.get("/api/sync/operations",...scoped,requirePermission("pos.view"),
  (req,res,next)=>req.get("X-Terminal-Id") ? requireTerminalContext()(req,res,next) : next(),async(req,res)=>{
  try{
    const business=getBusinessId(req),location=getLocationId(req);
    const {rows:[row]}=await pool.query(`SELECT
      (SELECT mode FROM businesses WHERE id=$1) AS mode,
      (SELECT station_expires_at FROM pos_terminals WHERE id=$4 AND business_id=$1 AND location_id=$2) AS "stationExpires",
      (SELECT last_error IS NOT NULL FROM sync_state WHERE stream='stock') AS "stockError",
      (SELECT expires_at FROM store_access WHERE user_id=$3) AS expires,
      (SELECT updated_at FROM sync_state WHERE stream='sweep' AND last_error IS NULL) AS sweep,
      (SELECT last_error IS NOT NULL FROM sync_state WHERE stream='workday') AS "shiftError",
      (SELECT device_info->>'bridgeContact' FROM pos_terminals WHERE business_id=$1 AND location_id=$2 AND id=$4 AND NOT is_sync_agent
        AND status='active' AND secret_hash IS NOT NULL) AS bridge,
      (SELECT device_info->>'queue' FROM pos_terminals WHERE business_id=$1 AND location_id=$2 AND id=$4
        AND NOT is_sync_agent AND status='active' AND secret_hash IS NOT NULL) AS queue,
      count(*)::int+(SELECT count(*)::int FROM store_delivery d JOIN store_work w USING(id) WHERE w.business_id=$1 AND w.location_id=$2 AND d.confirmed_at IS NULL)+(SELECT count(*)::int FROM cash_delivery d JOIN cash_holds h USING(origin)
        WHERE h.business_id=$1 AND h.location_id=$2 AND d.confirmed_at IS NULL) AS pending,
      count(*) FILTER(WHERE state='needs_review')::int+(SELECT count(*)::int FROM store_delivery d JOIN store_work w USING(id) WHERE w.business_id=$1 AND w.location_id=$2 AND d.needs_review AND d.confirmed_at IS NULL)+(SELECT count(*)::int FROM cash_delivery d JOIN cash_holds h USING(origin)
        WHERE h.business_id=$1 AND h.location_id=$2 AND d.needs_review AND d.confirmed_at IS NULL) AS disputed
      FROM sync_outbox WHERE business_id=$1 AND location_id=$2 AND state<>'acknowledged'`,
      [business,location,req.user!.id,Number(req.get("X-Terminal-Id"))||null]);
    const state = env.syncEnabled ? await backlog(pool,business,location) : undefined;
    const plan = req.subscriptionAccess;
    const canSell = !!req.terminal && row.mode !== "online_only" && plan?.accessMode === "full"
      && callerHasPermission(req,"pos.create_sale");
    return res.set("Cache-Control","no-store").json({data:{...row,store:env.syncEnabled,
      canSell,accessUntil:plan?.graceEndsAt ?? plan?.currentPeriodEnd,verifiedAt:Date.now(),
      stockDeferred:state && Boolean(env.stockRefreshPaused || state.blocked || row.stockError),
      pendingSales:state?.pending,
      ready:!env.syncEnabled||storeReady(),business,location,user:req.user!.id,generation:storeIdentity()?.generation??null}});
  }catch(error){return sendSafeError(res,error,"Cannot verify this counter.");}
});

router.get("/api/sync/review",...scoped,requirePermission("reports.sales.view"),async(req,res)=>{
  try{
    const business=getBusinessId(req),location=getLocationId(req);
    const search=z.string().trim().max(100).safeParse(req.query.search??"");
    if(!search.success)return res.status(400).json({message:"Shorten the receipt search."});
    const receipts=(await pool.query(`SELECT o.event_id,o.attempts,r.delivery_state AS delivery,
      (SELECT a.action FROM store_review_actions a WHERE a.event_id=o.event_id AND a.business_id=$1
       AND a.location_id=$2 ORDER BY a.id DESC LIMIT 1) AS last_action,r.store_invoice,r.origin_uuid,r.delivery_state,r.created_at,r.currency,
      r.facts->>'total' AS total,o.state AS reason FROM receipt_status r LEFT JOIN sync_outbox o ON
      o.business_id=r.business_id AND o.location_id=r.location_id AND o.kind='sale' AND o.entity_id=r.origin_uuid
      WHERE r.business_id=$1 AND r.location_id=$2 AND r.delivery_state<>'confirmed'
      AND position(lower($3) IN lower(concat_ws(' ',r.store_invoice,r.origin_uuid::text,r.provisional)))>0
      ORDER BY r.created_at,r.origin_uuid LIMIT 100`,[business,location,search.data])).rows;
    const activity=(await pool.query(`SELECT a.event_id,a.kind,a.ref,a.parent,a.state,a.amount,a.quantity,a.variant,
      a.recorded_at,a.origin,r.store_invoice,r.confirmed_invoice
      FROM branch_activity a LEFT JOIN receipt_status r ON r.business_id=a.business_id
        AND r.location_id=a.location_id AND r.origin_uuid=a.origin
      WHERE a.business_id=$1 AND a.location_id=$2
        AND CASE WHEN a.kind IN ('expense_payment','expense_void') THEN $4::boolean
          WHEN a.kind IN ('supplier_return','receiving') THEN $5::boolean
          WHEN a.kind IN ('stock','discrepancy','transfer') THEN $6::boolean ELSE true END
        AND position(lower($3) IN lower(concat_ws(' ',a.kind,a.ref::text,a.origin::text,r.store_invoice,r.confirmed_invoice)))>0
      ORDER BY a.xid DESC,a.seq DESC LIMIT 100`,[business,location,search.data,callerHasPermission(req,"expenses.view"),
        callerHasPermission(req,"purchases.view"),callerHasPermission(req,"inventory.view")])).rows;
    const cases=callerHasPermission(req,"sales.view")?(await pool.query(`SELECT s.id,s.origin,s.generation,s.kind,s.reason,
      s.created_at,s.requester,r.store_invoice,r.confirmed_invoice,r.facts->>'total' AS total,r.currency,
      d.outcome,d.activity,d.actor,d.decided_at,($4::boolean OR w.item IS NOT NULL) AS delivered
      FROM store_cases s JOIN receipt_status r ON r.business_id=s.business_id AND r.location_id=s.location_id AND r.origin_uuid=s.origin
      LEFT JOIN case_decisions d ON d.case_id=s.id LEFT JOIN workday_delivery w ON w.item=s.id
      WHERE s.business_id=$1 AND s.location_id=$2 AND position(lower($3) IN
        lower(concat_ws(' ',s.kind,s.origin,s.id,r.store_invoice,r.confirmed_invoice)))>0
      ORDER BY d.case_id IS NULL DESC,s.created_at DESC LIMIT 100`,[business,location,search.data,!env.syncEnabled])).rows:[];
    const shifts=(await pool.query(`SELECT h.event_id,h.generation,h.session_id,h.register_id,h.recorded_at,h.evidence->>'expected_cash' AS expected,
      h.evidence->>'counted_cash' AS counted,h.evidence->>'difference' AS variance,
      CASE WHEN $3 THEN d.event_id IS NOT NULL ELSE true END AS delivered
      ,s.actor AS signed_by,s.signed_at,s.explanation,($3 AND w.item IS NULL) AS sign_pending
      FROM shift_history h LEFT JOIN shift_delivery d USING(event_id)
      LEFT JOIN shift_signoffs s ON s.close_event=h.event_id LEFT JOIN workday_delivery w ON w.item=h.event_id
      WHERE h.business_id=$1 AND h.location_id=$2 AND h.category='session' AND h.evidence->>'status'='closed'
      ORDER BY h.recorded_at DESC LIMIT 30`,[business,location,env.syncEnabled])).rows;
    // Financial amounts belong to the reporting permission, never the public health probe.
    const health=env.syncEnabled?(await pool.query(`SELECT currency,
      (SELECT updated_at FROM sync_state WHERE stream='backup_verified') AS backup,
      (SELECT verified_at FROM store_runtime WHERE singleton) AS verified,
      (SELECT coalesce(sum(s.final_total),0) FROM sync_outbox o JOIN sales s
        ON s.id=o.local_id AND s.business_id=o.business_id AND s.sync_uuid=o.entity_id
        WHERE o.business_id=$1 AND o.location_id=$2 AND o.kind='sale' AND o.state<>'acknowledged') AS sales,
      (SELECT coalesce(sum(t.amount),0) FROM store_delivery d JOIN store_work w USING(id)
        JOIN store_decisions c USING(id) JOIN register_transactions t ON t.client_op_id=c.event::text AND t.business_id=w.business_id
        WHERE w.business_id=$1 AND w.location_id=$2 AND d.confirmed_at IS NULL AND t.reference_type='store_work') AS movements,
      (SELECT coalesce(sum(coalesce(o.payout,h.amount)),0) FROM cash_delivery d JOIN cash_outcomes o USING(origin)
        JOIN cash_holds h USING(origin) WHERE h.business_id=$1 AND h.location_id=$2 AND d.confirmed_at IS NULL
        AND o.reason<>'released') AS payouts,
      (SELECT count(*)::int FROM store_cases c LEFT JOIN case_decisions d ON d.case_id=c.id
        WHERE c.business_id=$1 AND c.location_id=$2 AND d.case_id IS NULL) AS unresolved
      FROM businesses WHERE id=$1`,[business,location])).rows[0]:undefined;
    return res.set("Cache-Control","no-store").json({data:{receipts,shifts,activity,cases,health}});
  }catch(error){return sendSafeError(res,error,"Unable to review store operations.");}
});

router.post("/api/sync/cases",...scoped,requirePermission("sales.view"),openCase);
router.post("/api/sync/cases/resolve",...scoped,requirePermission("reports.sales.view"),
  requirePermission("pos_terminal.manage"),requirePermission("sales.view"),decideCase);
router.post("/api/sync/signoff",...scoped,requirePermission("reports.sales.view"),
  requirePermission("pos_terminal.manage"),onlineManager,signShift);
const fleetAccess=[...scoped,requirePermission("pos_terminal.manage"),requirePermission("reports.sales.view")] as const;
const recoveryAccess=[...fleetAccess,requirePermission("sales.view")] as const;
router.get("/api/sync/recovery",...recoveryAccess,recoveryHealth);
router.post("/api/sync/recovery",...recoveryAccess,requireFullAccess,onlineManager,recoveryLookup);
router.post("/api/sync/review",...fleetAccess,async(req,res)=>{
  const parsed=z.strictObject({event:z.uuid(),request:z.uuid(),action:z.enum(["retry","escalate"])}).safeParse(req.body);
  const store=storeIdentity();
  if(!parsed.success || !store || !storeReady())return res.status(400).json({message:"Verify the original store and event."});
  const {event,request,action}=parsed.data;
  const business=getBusinessId(req),location=getLocationId(req),actor=req.user!.id;
  try{
    const ok=await transaction(async c=>{
      await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[request]);
      const args=[business,location,actor,event,action,request];
      const existing=await c.query(`SELECT FROM store_review_actions WHERE business_id=$1 AND location_id=$2
        AND actor_id=$3 AND event_id=$4 AND action=$5 AND request_id=$6`,args);
      if(existing.rowCount)return true;
      const {rows:[row]}=await c.query(`SELECT o.*,r.digest FROM sync_outbox o JOIN accepted_receipts r
        ON r.business_id=o.business_id AND r.location_id=o.location_id AND r.origin_uuid=o.entity_id AND r.sale_id=o.local_id
        WHERE o.business_id=$1 AND o.location_id=$2 AND o.event_id=$3 AND o.kind='sale' AND o.state='needs_review'
        FOR UPDATE OF o`,[business,location,event]);
      if(!row)return false;
      if(action==="retry"){
        try {
          const e=validateEvent(row.document);
          if(e.kind!=="sale"||e.intent!=="create"||e.eventId!==event||e.entityId!==row.entity_id||e.businessId!==business||
            e.locationId!==location||e.generation!==store.generation||row.generation!==store.generation||
            e.agentId!==store.terminalId||e.sequence!==Number(row.seq)||e.payload.accepted?.digest!==row.digest)return false;
        } catch {return false;}
        await c.query(`UPDATE sync_outbox SET state='pending',attempts=0,next_attempt=now()
          WHERE event_id=$1 AND state='needs_review'`,[event]);
      }
      await c.query(`INSERT INTO store_review_actions(business_id,location_id,actor_id,event_id,action,request_id)
        VALUES($1,$2,$3,$4,$5,$6)`,args);
      return true;
    });
    if(!ok)return res.status(409).json({message:"Refresh and check the original receipt. No changes made."});
    return res.json({data:{event,action,request}});
  }catch(error){return sendSafeError(res,error,"Unable to review event.");}
});

router.get("/api/sync/fleet",...fleetAccess,async(req,res)=>{
  try{
    const allowed=await getAssignedLocationScope(req);
    const {rows}=await pool.query(`SELECT t.location_id AS location,t.server_generation AS generation,
      h.sampled_at AS contact,h.summary,
      CASE WHEN h.sampled_at IS NULL THEN 'unknown' WHEN h.sampled_at<now()-interval '2 minutes' THEN 'stale'
        WHEN (h.summary->>'disputed')::int>0 THEN 'review'
        WHEN (h.summary->>'freeMiB')::int<1024 THEN 'low disk'
        WHEN (h.summary->>'certificateExpires')::timestamptz < now()+interval '14 days' THEN 'certificate'
        WHEN h.summary->>'backupVerified' IS NULL OR (h.summary->>'backupVerified')::timestamptz < now()-interval '24 hours' THEN 'backup overdue'
        WHEN EXISTS(SELECT FROM jsonb_array_elements(h.summary->'counters') p WHERE p->>'paired'='true' AND
          (p->>'bridge' IS NULL OR (p->>'bridge')::timestamptz<now()-interval '2 minutes' OR
           p->>'queue' IN ('paper_out','jammed','offline','attention','missing','unavailable'))) THEN 'hardware'
        WHEN (h.summary->>'pending')::int>0 OR (h.summary->>'shifts')::int>0 THEN 'pending'
        ELSE 'reporting' END AS state
      FROM pos_terminals t LEFT JOIN store_health h ON h.business_id=t.business_id AND h.location_id=t.location_id
       AND t.server_generation=h.generation WHERE t.is_sync_agent AND t.business_id=$1 AND t.status='active'
       AND t.server_generation IS NOT NULL AND ($2::int[] IS NULL OR t.location_id=ANY($2::int[])) ORDER BY t.location_id`,
       [getBusinessId(req),allowed]);
    return res.set("Cache-Control","no-store").json({data:rows});
  }catch(error){return sendSafeError(res,error,"Cannot read fleet status.");}
});
router.post("/api/sync/support",...fleetAccess,async(req,res)=>{
  if(req.body?.consent!==true) return res.status(400).json({message:"Confirm export first."});
  try{
    const businessId=getBusinessId(req),locationId=getLocationId(req);
    const data=await db.transaction(async tx=>{
      const reference=crypto.randomUUID();
      const states=(await tx.execute(sql`SELECT state,count(*)::int AS count FROM sync_outbox
        WHERE business_id=${businessId} AND location_id=${locationId} GROUP BY state`)).rows;
      const commands=(await tx.execute(sql`SELECT h.status,count(*)::int AS count FROM hardware_commands h JOIN pos_terminals t
        ON h.terminal_id=t.id AND h.business_id=t.business_id WHERE t.business_id=${businessId} AND t.location_id=${locationId}
        AND h.created_at>now()-interval '24 hours' GROUP BY h.status`)).rows;
      await recordAuditInTx(tx,{businessId,locationId,actorUserId:req.user!.id,action:"support.export",entityType:"location",
        entityId:locationId,metadata:{reference}});
      return {reference,generated:new Date(),profile:env.runtime,states,commands};
    });
    return res.set("Cache-Control","no-store").json({data});
  }catch(error){return sendSafeError(res,error,"Unable to export diagnostics.");}
});

router.get(
  "/api/sync/status",
  requireAuth,
  requireBusinessContext(),
  async (req: Request, res: Response) => {
    try {
      const businessId = getBusinessId(req);
      const store = storeIdentity();
      const state = env.syncEnabled && store && store.businessId === businessId
        ? await backlog(pool, businessId, store.locationId) : undefined;
      if (env.syncEnabled && !state) {
        return res.status(503).json({message:"Verify this branch before checking receipts."});
      }
      const [pending] = state ? [{count:state.pending, oldestId:state.oldest}] : await db
        .select({count: sql<number>`COUNT(*)::int`, oldestId: sql<number | null>`MIN(${sales.id})`})
        .from(sales).where(and(eq(sales.businessId,businessId), isNull(sales.syncedAt),
          eq(sales.channel,"pos"), eq(sales.status,"completed")));
      const streams = await db.select().from(syncState);
      const queues=state && store ? await deliveryQueues(pool,store) : undefined;
      const delivery = state ? {
        ...(await pool.query('SELECT mode,reason,retry_at AS "retryAt" FROM sync_delivery WHERE singleton')).rows[0],
        oldestAgeSeconds:state.oldestAgeSeconds,queueReason:state.queueReason,
        outstanding:state.outstanding, waiting:state.waiting, review:state.review, customers:state.customers,
        stockDeferred:env.stockRefreshPaused || state.blocked || streams.some(s=>s.stream==="stock" && s.lastError),
      } : undefined;
      res.status(200).json({
        data: {
          lanMode: env.syncEnabled,
          delivery,
          agentEnabled: isSyncAgentConfigured(),
          pendingCount: pending?.count ?? 0,
          oldestPendingSaleId: pending?.oldestId ?? null,
          streams: streams.map((stream) => ({
            stream: stream.stream,
            ...queues?.get(stream.stream),
            cursor: stream.cursor,
            lastPushAt: stream.lastPushAt,
            lastPullAt: stream.lastPullAt,
            lastError: stream.lastError,
            updatedAt: stream.updatedAt,
          })),
        },
      });
    } catch (err: unknown) {
      return sendSafeError(res, err, "Unable to load sync status.");
    }
  },
);

function isSyncAgentConfigured(): boolean {
  return env.syncEnabled && storeReady();
}

export default router;
