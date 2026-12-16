import {receiveWork,workReceipts} from "../../sync/work.js";
import {receiveCash,receiveReleases} from "../../sync/cash.js";
import {receiveReviews} from "../../sync/cases.js";
import {ingest,workday} from "../../sync/operations.js";
import {publishPage,requestSchema,StalePublication} from "../../sync/stockFeed.js";
import {activateEvents,lookupReceipt,receiveEvent} from "../../sync/inbox.js";
import express from "express";
import { z } from "zod";
import type { Request, Response } from "express";
import { requireSyncAgentAuth, getSyncAgent } from "../../middleware/syncAuth.js";
import { bridgePollRateLimit } from "../../middleware/rateLimit.js";
import { sendSafeError } from "../../utils/safeError.js";
import {
  applyOps,
  getBootstrap,
  getCatalogDelta,
  getCustomersDelta,
  getStockSnapshot,
  type SyncOp,
} from "./sync.service.js";

/**
 * LAN sync endpoints (Phase 2) — authenticate the shop's sync-agent
 * terminal (secret credential, is_sync_agent required), never a user
 * session. Rate limited by terminal like the bridge poll endpoints.
 */
const router = express.Router();

const syncAgent = [bridgePollRateLimit, requireSyncAgentAuth()] as const;

router.get(["/api/sync/bootstrap", "/api/sync/stock"], ...syncAgent, (_req, res) => {
  res.status(426).json({ message: "Upgrade the LAN server. Preserve pending receipts and contact support." });
});

router.post("/api/sync/store-work",...syncAgent,receiveWork);
router.post("/api/sync/store-work/receipts",...syncAgent,workReceipts);
router.post("/api/sync/cash-outcome",...syncAgent,receiveCash);
router.post("/api/sync/cash-releases",...syncAgent,receiveReleases);
router.post("/api/sync/case-batch",...syncAgent,receiveReviews);
router.post("/api/sync/workday",...syncAgent,async(req,res)=>{
  const parsed=workday.safeParse(req.body);
  if(!parsed.success) return res.status(400).json({message:"Check shift records."});
  try {return res.json(await ingest(getSyncAgent(req),parsed.data));}
  catch(error){return sendSafeError(res,error,"Check the store shift and its receipts.");}
});

router.post("/api/sync/revisions", ...syncAgent, async (req,res) => {
  const request = requestSchema.safeParse(req.body);
  const agent=getSyncAgent(req);
  if (!request.success || !agent.generation) return res.status(400).json({message:"Check store revision and generation."});
  try {
    res.set("Cache-Control","no-store").json({data:await publishPage(agent,request.data,req.get("X-Store-Serial-States")==="1")});
  } catch (error) {
    if(error instanceof StalePublication) return res.status(409).json({message:"Restart the staged inventory download."});
    return sendSafeError(res,error,"Unable to prepare the store inventory revision.");
  }
});

router.get("/api/sync/bootstrap/v2", ...syncAgent, async (req: Request, res: Response) => {
  try {
    const data = await getBootstrap(getSyncAgent(req),req.get("X-Store-Work")==="251",req.get("X-Store-Allowances")==="252",req.get("X-Store-Team")==="253");
    res.set("Cache-Control","no-store").status(200).json({ data: {...data, cloudTime:Date.now(), cashReleaseBatch:1} });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to build the sync bootstrap.");
  }
});

router.get(
  "/api/sync/catalog",
  ...syncAgent,
  async (req: Request, res: Response) => {
    try {
      const agent = getSyncAgent(req);
      const since =
        typeof req.query.since === "string" ? req.query.since : null;
      const data = await getCatalogDelta(agent.businessId, since);
      res.status(200).json({ data });
    } catch (err: unknown) {
      return sendSafeError(res, err, "Unable to build the catalog delta.");
    }
  },
);

router.get("/api/sync/stock/initial", ...syncAgent, async (req: Request, res: Response) => {
  try {
    const data = await getStockSnapshot(getSyncAgent(req));
    res.status(200).json({ data });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to build the stock snapshot.");
  }
});

router.get(
  "/api/sync/customers",
  ...syncAgent,
  async (req: Request, res: Response) => {
    try {
      const agent = getSyncAgent(req);
      const since =
        typeof req.query.since === "string" ? req.query.since : null;
      const data = await getCustomersDelta(agent.businessId, since);
      res.status(200).json({ data });
    } catch (err: unknown) {
      return sendSafeError(res, err, "Unable to build the customers delta.");
    }
  },
);

router.post("/api/sync/events/activate", ...syncAgent, async (req,res) => {
  const active = await activateEvents(getSyncAgent(req));
  res.status(active ? 200 : 409).json({ data:{active,version:1} });
});
router.get("/api/sync/events/:eventId", ...syncAgent, async (req,res) => {
  const id = z.string().uuid().safeParse(req.params.eventId);
  if (!id.success) return res.status(400).json({message:"Check the event UUID."});
  res.set("Cache-Control","no-store").json({data:await lookupReceipt(getSyncAgent(req),id.data)});
});
router.post("/api/sync/events", ...syncAgent, async (req,res) => {
  const batch = z.strictObject({events:z.array(z.unknown()).min(1).max(100)}).safeParse(req.body);
  if (!batch.success) return res.status(400).json({message:"Send 1–100 versioned events."});
  const results = [];
  for (const event of batch.data.events) results.push(await receiveEvent(getSyncAgent(req),event));
  return res.json({data:{results}});
});

const opsSchema = z.object({
  ops: z
    .array(
      z.object({
        opId: z.string().trim().min(8).max(120),
        type: z.enum(["customer.create", "sale.create"]),
        recordedAt: z.string().optional(),
        payload: z.unknown(),
      }),
    )
    .max(200),
});

router.post("/api/sync/ops", ...syncAgent, async (req: Request, res: Response) => {
  try {
    const parsed = opsSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid sync ops.",
        errors: parsed.error.flatten(),
      });
    }
    const results = await applyOps(getSyncAgent(req), parsed.data.ops as SyncOp[]);
    res.status(200).json({ data: { results } });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to apply sync ops.");
  }
});

export default router;
