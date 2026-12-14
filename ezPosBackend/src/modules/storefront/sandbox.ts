import { inventoryQuery, validCatalogQuery, storefrontPath } from "./requestContract.js";
import { quoteReceipt } from "./quoteReceipt.js";
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Request, Response } from "express";
import { z } from "zod";
import { db } from "../../db/schema/index.js";
import { getBusinessId } from "../../middleware/business.js";
import { recordAuditInTx } from "../../services/audit.js";
import { ConflictError } from "../../utils/handleError.js";
import { sendSafeError } from "../../utils/safeError.js";

// A separate synthetic catalog and per-credential ledger. No call to commerce,
// messaging, payment, stock, external clients or the general order service.
const line = z
  .object({ variantId: z.literal(1), quantity: z.number().int().positive().max(10) })
  .strict();
const body = z
  .object({
    lines: z.array(line).min(1).max(10),
    customer: z.object({ name: z.string().trim().min(1).max(100) }).strict(),
    quoteToken: z.string().max(100).optional(),
    reviewedTotal: z.number().optional(),
    paymentMethod: z.literal("cod").optional(),
  })
  .strict();

export async function sandbox(req: Request, res: Response) {
  const key = req.storefront!.keyId;
  const path = storefrontPath(req).split("/storefront/")[1] ?? "";
  res.set("Cache-Control", "no-store").set("X-Ezpos-Environment", "sandbox");
  const ok = (data: unknown, status = 200) =>
    res.status(status).json({ success: true, sandbox: true, data });
  const missing = () => res.status(404).json({ success: false, message: "Unknown sample resource." });
  try {
    if (path === "shipping-options") return ok({currency:"BDT",zones:[],standard:{fee:0,freeFrom:null}});
    if (path === "categories" || path === "brands") return ok([]);
    if (path === "orders" || path === "quote") {
      const parsed = body.safeParse(req.body);
      if (!parsed.success)
        return res
          .status(400)
          .json({ success: false, message: "Use sample variant 1 and a fictional customer name only." });
      const qty = parsed.data.lines.reduce((n, l) => n + l.quantity, 0);
      const quote = {
        total: qty * 250,
        subtotal: qty * 250,
        currency: "BDT",
        deliveryFee: 0,
        reserved: false,
        lines: [{ variantId: 1, unitPrice: 250, lineTotal: qty * 250 }],
      };
      const { quoteToken, reviewedTotal, ...cart } = parsed.data;
      const proof = quoteReceipt(key, { ...cart, lines: qty });
      if (path === "quote") return ok({ ...quote, ...proof.issue(quote) });
      const ref = String(req.get("Idempotency-Key") ?? "").trim();
      if (
        ref.length < 8 ||
        ref.length > 120 ||
        (storefrontPath(req).startsWith("/api/v2/") && parsed.data.reviewedTotal === undefined)
      )
        return res.status(400).json({
          success: false,
          message: "Review the quote and supply a checkout reference (8–120 characters).",
        });
      if (parsed.data.reviewedTotal !== undefined && parsed.data.reviewedTotal !== quote.total)
        return res.status(409).json({ success: false, quote, message: "Review the sample total." });
      const hash = createHash("sha256")
        .update(JSON.stringify({ ...cart, reviewedTotal, lines: qty }))
        .digest("hex");
      const result = await db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(9031,${key})`);
        const {
          rows: [prev],
        } = await tx.execute<{ id: number; fingerprint: string }>(
          sql`SELECT id,fingerprint FROM channel_sandbox_orders WHERE key_id=${key} AND reference=${ref}`,
        );
        if (prev) {
          if (prev.fingerprint !== hash) throw new ConflictError("Checkout reference already used.");
          return { orderId: prev.id, duplicated: true };
        }
        if (storefrontPath(req).startsWith("/api/v2/") && !proof.matches(quoteToken, quote))
          throw new ConflictError("Quote expired or the sample cart changed. Request a new quote.");
        const {
          rows: [row],
        } = await tx.execute<{
          id: number;
        }>(sql`INSERT INTO channel_sandbox_orders(key_id,reference,fingerprint,quantity)
        SELECT ${key},${ref},${hash},${qty} WHERE ${qty}+(SELECT coalesce(sum(quantity),0) FROM channel_sandbox_orders WHERE key_id=${key})<=10 RETURNING id`);
        if (!row) throw new ConflictError("Sample stock exhausted. Reset the sandbox.");
        return { orderId: row.id, duplicated: false };
      });
      return ok(
        {
          ...result,
          total: quote.total,
          status: "pending",
          paymentStatus: "unpaid",
          currency: "BDT",
          invoiceNumber: "DEMO-" + result.orderId,
        },
        201,
      );
    }
    if (req.method === "POST")
      return res.status(409).json({
        success: false,
        message: "Sample orders cannot be fulfilled. Reset your sandbox to release stock.",
      });
    if (path.startsWith("orders/")) {
      const id = Number(req.params.orderId);
      if (!Number.isSafeInteger(id) || id < 1) return missing();
      const {
        rows: [row],
      } = await db.execute<{ quantity: number }>(
        sql`SELECT quantity FROM channel_sandbox_orders WHERE key_id=${key} AND id=${id}`,
      );
      return row
        ? ok({
            id,
            status: "pending",
            total: row.quantity * 250,
            paymentStatus: "unpaid",
            invoiceNumber: "DEMO-" + id,
          })
        : missing();
    }
    const {
      rows: [row],
    } = await db.execute<{ remaining: number }>(
      sql`SELECT (10-coalesce(sum(quantity),0))::integer remaining FROM channel_sandbox_orders WHERE key_id=${key}`,
    );
    const available = row?.remaining ?? 0;
    const sample = {
      id: 1,
      name: "Sample notebook",
      images: [],
      hasVariants: false,
      variants: [{ id: 1, sku: "DEMO-1", price: 250, available, availability: available }],
    };
    if (path === "products" && !validCatalogQuery(req,res)) return;
    if (path === "products")
      return res.json({
        success: true,
        sandbox: true,
        products: [sample],
        page: 1,
        pageSize: 20,
        total: 1,
      });
    if (path === "products/1") return ok(sample);
    if (path === "inventory") {
      const query = inventoryQuery(req,res);
      if (!query) return;
      return ok({ availability: query.variantIds.includes(1) ? { "1": available } : {}, truncated: query.truncated });
    }
    return missing();
  } catch (error) {
    sendSafeError(res, error, "Unable to complete the sandbox request.");
  }
}

export async function resetSandbox(req: Request, res: Response) {
  const business = getBusinessId(req),
    key = Number(req.params.keyId);
  if (!Number.isSafeInteger(key) || key < 1)
    return res.status(400).json({ success: false, message: "Invalid key." });
  try {
    await db.transaction(async (tx) => {
      const owned = await tx.execute(
        sql`SELECT id FROM storefront_api_keys WHERE id=${key} AND business_id=${business} AND sandbox_only AND revoked_at IS NULL FOR UPDATE`,
      );
      if (!owned.rowCount) throw new ConflictError("Choose an active sandbox key.");
      await tx.execute(sql`SELECT pg_advisory_xact_lock(9031,${key})`);
      await tx.execute(sql`DELETE FROM channel_sandbox_orders WHERE key_id=${key}`);
      await recordAuditInTx(tx, {
        businessId: business,
        actorUserId: req.user!.id,
        action: "sandbox.reset",
        entityType: "api_key",
        entityId: key,
      });
    });
    return res.json({ success: true, message: "Sample orders cleared. Ten sample units restored." });
  } catch (error) {
    sendSafeError(res, error, "Unable to reset the sample store.");
  }
}
