import { z } from "zod";
import { pool } from "../../db/schema/index.js";
import { ConflictError, ForbiddenError, NotFoundError } from "../../utils/handleError.js";
import { createCommand, getCommandStatus } from "../hardware/commands.service.js";
import type { HardwareCommandView } from "../hardware/terminals.service.js";
import { queuePrint } from "../hardware/printing.js";
import { getSaleReceipt } from "../sales/sales.service.js";
import { catalogPage, type till, trackingEnabled } from "./androidCheckout.js";
import { installedBarcode } from "./installedBarcode.js";

const id = z.number().int().positive().max(2147483647);
const job = z.discriminatedUnion("action", [
  z.object({ action: z.literal("status"), id }).strict(),
  z.object({ action: z.literal("drawer"), key: z.uuid() }).strict(),
  z.object({ action: z.literal("receipt"), key: z.uuid(), copy: z.boolean(), requestId: z.uuid() }).strict(),
  z.object({ action: z.literal("label"), variantId: id, barcode: z.string().min(1).max(40), requestId: z.uuid() }).strict(),
]);

function summary(row: HardwareCommandView) {
  const result = row.result;
  const queue = result && typeof result === "object" && "queue" in result ? result.queue : undefined;
  return { id: row.id, terminalId: row.terminalId, type: row.type, status: row.status,
    ...(typeof queue === "string" && ["offline","paper_out","jammed","attention","missing","unavailable","unknown"].includes(queue) && { queue }) };
}

export async function androidHardware(s: Awaited<ReturnType<typeof till>>, input: unknown) {
  const body = job.parse(input);
  const { businessId, locationId, userId, terminalId } = s;
  if (body.action === "status") {
    const own = await pool.query(`SELECT FROM hardware_commands
      WHERE business_id=$1 AND terminal_id=$2 AND requested_by=$3 AND id=$4`,
      [businessId, terminalId, userId, body.id]);
    if (!own.rowCount) throw new NotFoundError("Command not found.");
    const row = await getCommandStatus(businessId, body.id, [locationId]);
    if (row.terminalId !== terminalId || row.requestedBy !== userId) throw new NotFoundError("Command not found.");
    return summary(row);
  }
  const required = body.action === "label" ? ["products.print_labels", "products.view"] :
    body.action === "drawer" ? ["cash_drawer.open", "pos.create_sale"] : ["pos.create_sale"];
  if (!required.every(p => s.permissions.includes(p))) throw new ForbiddenError("Check cashier permissions.");

  // Web traffic also updates last_seen_at. Only authenticated bridge traffic
  // contributes to bridgeContact. Do not leave jobs waiting for an absent PC.
  const live = await pool.query(`SELECT FROM pos_terminals WHERE id=$1 AND business_id=$2 AND location_id=$3
    AND secret_hash IS NOT NULL AND status='active' AND NOT is_sync_agent
    AND device_info->>'bridgeContact' BETWEEN
      to_char((clock_timestamp()-interval '45 seconds') AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      AND to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
    [terminalId, businessId, locationId]);
  if (!live.rowCount) throw new ConflictError("Check the Windows bridge paired to this Android register.");

  if (body.action === "label") {
    const tracking = trackingEnabled(s);
    const match = await installedBarcode(businessId, body.barcode, tracking);
    const { items: [item] } = await catalogPage(s, tracking ? { tracked: "1" } : {}, body.variantId);
    if (!item || item.barcode !== body.barcode || match.matchType === "not_found" ||
        match.matchType === "ambiguous" || match.variantId !== body.variantId || match.unit || match.weight)
      throw new ConflictError("Refresh the product and check its base barcode.");
    const { labelRaster } = await import("../hardware/androidRaster.js");
    const bitmap = await labelRaster(String(item.name), body.barcode, Number(item.price));
    return summary(await queuePrint({ terminalId, type: "print_label", copies: 1, requestId: body.requestId, bitmap },
      businessId, locationId, userId));
  }

  // Resolve the original signed checkout key within this cashier's counter.
  // The phone never chooses a sale ID, queue, bitmap, pulse duration or printer.
  const { rows: [sale] } = await pool.query(`SELECT s.id FROM sales s JOIN accepted_receipts a
      ON a.business_id=s.business_id AND a.sale_id=s.id AND a.counter_id=s.terminal_id AND a.cashier_id=s.cashier_user_id
    WHERE s.business_id=$1 AND s.location_id=$2 AND s.terminal_id=$3 AND s.cashier_user_id=$4
      AND s.idempotency_key=$5 AND s.status='completed' AND s.channel='pos'`,
    [businessId, locationId, terminalId, userId, body.key]);
  if (!sale) throw new NotFoundError("Check the saved sale on the original register.");
  const saleId = Number(sale.id);
  if (body.action === "drawer") {
    return summary(await createCommand({ businessId, locationId, requesterId: userId, terminalId, counterId: terminalId,
      type: "drawer_open", saleId, requestId: body.key }));
  }
  const receipt = await getSaleReceipt(businessId, saleId, [locationId], { includeCouponInDiscount: true });
  if (receipt.payments.length !== 1 || receipt.payments[0]?.method !== "cash" || receipt.dueAmount > 0)
    throw new ConflictError("Choose a paid cash receipt.");
  const { receiptRaster } = await import("../hardware/androidRaster.js");
  const bitmap = await receiptRaster(receipt, body.copy);
  return summary(await queuePrint({ terminalId, type: "print_receipt", saleId, automatic: !body.copy,
    requestId: body.requestId, bitmap }, businessId, locationId, userId));
}
