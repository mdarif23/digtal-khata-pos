import { createHash } from "node:crypto";
import type { Request, Response } from "express";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/schema/index.js";
import { hardwareCommands } from "../../db/schema/posTerminals.js";
import { sales } from "../../db/schema/sales.js";
import { getBusinessId } from "../../middleware/business.js";
import { getLocationId } from "../../middleware/location.js";
import { getTerminalId } from "../../middleware/terminalContext.js";
import { callerHasPermission } from "../../middleware/permissions.js";
import { recordAuditInTx } from "../../services/audit.js";
import { BadRequestError, ConflictError, NotFoundError } from "../../utils/handleError.js";
import { sendSafeError } from "../../utils/safeError.js";
import { assertExecutableTerminal, expireStaleCommands, sweepCommands } from "./commands.service.js";
import { toCommandView } from "./terminals.service.js";

const common = {
  terminalId: z.number().int().positive(),
  requestId: z.string().uuid(),
  bitmap: z.string().min(1).max(96000),
};
const printJob = z.discriminatedUnion("type", [
  z.object({ ...common, type: z.literal("print_receipt"), saleId: z.number().int().positive(), automatic: z.boolean() }).strict(),
  z.object({ ...common, type: z.literal("print_label"), copies: z.number().int().min(1).max(50) }).strict(),
]);

export async function submitPrint(req: Request, res: Response) {
  try {
    const parsed = printJob.safeParse(req.body);
    if (!parsed.success) throw new BadRequestError("Invalid printer request.");
    const job = parsed.data;
    const receipt = job.type === "print_receipt";
    if (!callerHasPermission(req, receipt ? "pos.create_sale" : "products.print_labels")) {
      return res.status(403).json({ success: false, message: "Printing permission required." });
    }
    const terminalId = getTerminalId(req);
    if (!terminalId || terminalId !== job.terminalId) throw new BadRequestError("Bind this counter first.");
    const data = await queuePrint(job, getBusinessId(req), getLocationId(req), req.user!.id);
    return res.status(201).json({success: true, data});
  } catch (error) {
    return sendSafeError(res, error, "Cannot queue print job.");
  }
}

// Both callers authenticate the actor and enforce permissions and terminal
// binding before using the same transactional queue and deduplication keys.
export async function queuePrint(job: z.infer<typeof printJob>, businessId: number, locationId: number, user: number) {
    const receipt = job.type === "print_receipt";
    const terminalId = job.terminalId;
    const pixels = Buffer.from(job.bitmap, "base64");
    if (pixels.toString("base64") !== job.bitmap || (receipt
      ? pixels.length === 0 || pixels.length % 72 !== 0
      : pixels.length !== 49 * 296)) throw new BadRequestError("Check the paper size and image.");
    const saleId = receipt ? job.saleId : null;
    const key = receipt && job.automatic ? "sale:" + saleId : job.requestId;
    const fingerprint = createHash("sha256").update(JSON.stringify({ ...job, requestId: key })).digest("hex");
    return db.transaction(async tx => {
      const terminal = await assertExecutableTerminal(tx, businessId, terminalId);
      if (terminal.locationId !== locationId) throw new NotFoundError("Terminal not found.");
      if (saleId) {
        const [sale] = await tx.select({ id: sales.id }).from(sales).where(and(
          eq(sales.businessId, businessId), eq(sales.id, saleId), eq(sales.locationId, locationId),
          eq(sales.terminalId, terminalId), eq(sales.status, "completed"),
        )).for("share");
        if (!sale) throw new BadRequestError("Choose a completed sale on this terminal.");
      }
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key},1))`);
      const existing = (await tx.execute(sql`SELECT command_id,fingerprint FROM hardware_print_jobs
        WHERE business_id=${businessId} AND request_key=${key}`)).rows[0];
      if (existing) {
        await sweepCommands(tx, terminalId);
        const [prior] = await tx.select().from(hardwareCommands).where(eq(hardwareCommands.id, Number(existing.command_id)));
        if (!prior || prior.requestedBy !== user || existing.fingerprint !== fingerprint)
          throw new ConflictError("Print already requested. Check the printer before making a copy.");
        return toCommandView(prior);
      }
      const [row] = await tx.insert(hardwareCommands).values({
        businessId, terminalId, requestedBy: user, saleId, type: job.type,
        expiresAt: new Date(Date.now() + 20000),
      }).returning();
      if (!row) throw new Error("Print request unavailable.");
      const copies = receipt ? 1 : job.copies;
      await tx.execute(sql`INSERT INTO hardware_print_jobs(command_id,business_id,request_key,fingerprint,bitmap,copies)
        VALUES(${row.id},${businessId},${key},${fingerprint},${job.bitmap},${copies})`);
      await recordAuditInTx(tx, {
        businessId, actorUserId: user, locationId, action: "hardware.command_created",
        entityType: "hardware_command", entityId: row.id, metadata: { type: job.type, terminalId, saleId, copies },
      });
      return toCommandView(row);
    });
}

export async function printStatus(req: Request, res: Response) {
  try {
    const terminalId = getTerminalId(req);
    const id = Number(req.params.id);
    if (!terminalId || !Number.isSafeInteger(id)) throw new NotFoundError("Print job not found.");
    await expireStaleCommands(terminalId);
    const [row] = await db.select().from(hardwareCommands).where(and(
      eq(hardwareCommands.id, id), eq(hardwareCommands.businessId, getBusinessId(req)),
      eq(hardwareCommands.terminalId, terminalId), eq(hardwareCommands.requestedBy, req.user!.id),
    ));
    if (!row || row.type === "drawer_open") throw new NotFoundError("Print job not found.");
    return res.json({ success: true, data: toCommandView(row) });
  } catch (error) {
    return sendSafeError(res, error, "Cannot check print job.");
  }
}
