import { purchaseItems } from "../../../db/schema/purchaseItems.js";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { DbTransaction } from "../purchase.types.js";
import { inventoryBatches } from "../../../db/schema/inventoryBatches.js";
import type { Items } from "./receive.types.js";
import { serialNumbers } from "../../../db/schema/serialNumbers.js";
import { purchases } from "../../../db/schema/purchases.js";
import { purchasePayments } from "../../../db/schema/purchasePayments.js";
import { productVariants } from "../../../db/schema/productVariants.js";
import { purchaseReceivingRecords } from "../../../db/schema/purchaseReceivingRecords.js";
import { materializePrice } from "../../pricing/pricing.history.js";
import { roundMoney } from "../../../utils/roundMoney.js";
import { invoiceAdjustedReceivedAmount } from "./receive.calculations.js";

// Every function takes the caller's server-verified businessId (from
// requireBusinessContext) and scopes all reads and writes to it.
// Pure calculations live in receive.calculations.ts; inventory writes
// (stock/movements) live in modules/inventory — this file keeps the
// receive-specific writers (batches, serials, receiving records) and
// purchase persistence.

export async function updatePurchaseItems(
  tx: DbTransaction,
  businessId: number,
  purchaseItemId: number,
  quantities: {
    receivedQuantity: number;
    deliveredQuantity: number;
    rejectedQuantity: number;
  },
) {
  // D1 (batch-authoritative): the line's unit_cost stays the PO order cost.
  // The cost entered at each receive session is persisted on that session's
  // inventory_batches rows (purchase_price), never overwritten here.
  // delivered/rejected accumulate the discrepancy split; `quantity` (the
  // ordered amount) is NEVER mutated by receiving.
  await tx
    .update(purchaseItems)
    .set({
      receivedQuantity: quantities.receivedQuantity,
      deliveredQuantity: quantities.deliveredQuantity,
      rejectedQuantity: quantities.rejectedQuantity,
    })
    .where(
      and(
        eq(purchaseItems.id, purchaseItemId),
        eq(purchaseItems.businessId, businessId),
      ),
    );
}
export async function updateProductVariants(
  tx: DbTransaction,
  businessId: number,
  sellingPrice: number,
  variantId: number,
  audit: { actorUserId: number | null; purchaseId: number; locationId: number; unitCost: number },
) {
  const [previous] = await tx.select({ price: productVariants.sellingPrice }).from(productVariants)
    .where(and(eq(productVariants.id, variantId), eq(productVariants.businessId, businessId))).for("update");
  const newPrice = roundMoney(sellingPrice);
  if (!previous || previous.price === newPrice) return;
  await materializePrice(tx, {
    businessId, variantId, oldPrice: previous.price, newPrice, actorUserId: audit.actorUserId,
    locationId: audit.locationId, cost: audit.unitCost, ruleId: null, source: "manual",
    reason: "Purchase receiving price edit", auditAction: "pricing.price.receive_edit",
    auditMetadata: { purchaseId: audit.purchaseId, costBasis: "accepted purchase unit cost" },
  });
}
export async function insertInventoryBatches(
  tx: DbTransaction,
  businessId: number,
  locationId: number,
  receiveItem: Items,
  variantId: number,
  purchaseItemId: number,
  receivingRecordId: number | undefined,
  manufacturerLotIds: ReadonlyMap<Items["batches"][number], number>,
) {
  let rows;

  if (receiveItem.trackingType === "batch") {
    rows = (receiveItem.batches ?? []).map((batch) => ({
      businessId,
      locationId,
      variantId,
      purchaseItemId,
      receivingRecordId,
      batchNumber: batch.batchNumber,
      manufacturerLotId: manufacturerLotIds.get(batch),
      purchasePrice: receiveItem.unitCost,
      quantityReceived: batch.quantity,
      quantityRemaining: batch.quantity,
      manufacturedDate: batch.manufacturedDate,
      expiryDate: batch.expiryDate,
    }));
  } else {
    // serial or no tracking: one automatic batch for this receive
    const quantity =
      receiveItem.trackingType === "serial"
        ? (receiveItem.serialNumbers ?? []).length
        : receiveItem.receiveNow;

    rows =
      quantity > 0
        ? [
            {
              businessId,
              locationId,
              variantId,
              purchaseItemId,
              receivingRecordId,
              batchNumber: `AUTO-${purchaseItemId}-${Date.now()}`, // batchNumber is notNull
              purchasePrice: receiveItem.unitCost,
              quantityReceived: quantity,
              quantityRemaining: quantity,
            },
          ]
        : [];
  }

  if (rows.length === 0) return [];

  // One insert per row: multi-row drizzle inserts emit the table's full
  // column list (with `default` placeholders), which would break against a
  // database that has not had the landed-cost columns (migration 0042)
  // applied yet. Single-row inserts only name the provided columns.
  const inserted: { id: number }[] = [];
  for (const row of rows) {
    const [batch] = await tx
      .insert(inventoryBatches)
      .values(row)
      .returning({ id: inventoryBatches.id });
    inserted.push(batch!);
  }
  return inserted;
}
export async function insertSerialNumbers(
  tx: DbTransaction,
  businessId: number,
  locationId: number,
  receiveItem: Items,
  variantId: number,
  purchaseItemId: number,
  batchId: number,
) {
  const serials = receiveItem.serialNumbers ?? [];

  const serialNumbersToInsert = serials.map((serialNumber) => ({
    businessId,
    locationId,
    variantId,
    purchaseItemId,
    serialNumber,
    batchId
  }));

  await tx.insert(serialNumbers).values(serialNumbersToInsert);
}
// Reprice the ordered units covered by each batch. Excess units stay in stock
// at their receipt cost. Legacy units without batches keep their order cost.
export const receiptCostAdjustment = sql<number>`
  CASE WHEN purchase_items.received_quantity > 0 THEN (
    SELECT COALESCE(SUM((batch.purchase_price - purchase_items.unit_cost) * GREATEST(0, LEAST(
      batch.quantity_received,
      purchase_items.quantity - purchase_items.cancelled_quantity - batch.prior_quantity
        - GREATEST(0, purchase_items.received_quantity - batch.batched_quantity)
    ))), 0)
    FROM (
      SELECT b.purchase_price, b.quantity_received::numeric AS quantity_received,
        COALESCE(SUM(b.quantity_received::numeric) OVER (
          ORDER BY b.id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
        ), 0) AS prior_quantity,
        SUM(b.quantity_received::numeric) OVER () AS batched_quantity
      FROM inventory_batches b
      WHERE b.business_id = purchase_items.business_id
        AND b.purchase_item_id = purchase_items.id
    ) batch
  ) ELSE 0 END
`.mapWith(Number);

const originalLineTotal = sql<number>`ROUND(
  COALESCE(${purchaseItems.enteredQuantity} * ${purchaseItems.enteredUnitPrice},
           ${purchaseItems.quantity} * ${purchaseItems.unitCost})
  - ${purchaseItems.discount} + ${purchaseItems.tax}, 2
)`.mapWith(Number);

export async function getAllPurchaseItems(
  tx: DbTransaction,
  businessId: number,
  purchaseId: number,
) {
  return await tx
    .select({
      quantity: purchaseItems.quantity,
      receivedQuantity: purchaseItems.receivedQuantity,
      cancelledQuantity: purchaseItems.cancelledQuantity,
      unitCost: purchaseItems.unitCost,
      originalTotal: originalLineTotal,
      receiptCostAdjustment,
    })
    .from(purchaseItems)
    .where(
      and(
        eq(purchaseItems.purchaseId, purchaseId),
        eq(purchaseItems.businessId, businessId),
      ),
    );
}

export interface ReceivingRecordInput {
  purchaseId: number;
  purchaseItemId: number;
  variantId: number;
  locationId: number;
  acceptedQuantity: number;
  rejectedQuantity: number;
  unitCost: number;
  currency: string;
  rejectionCategory?: string | undefined;
  rejectionReason?: string | undefined;
  overReceived: boolean;
  approvalReason?: string | undefined;
  receivedByUserId: number;
  approvedByUserId?: number | undefined;
  /** UOM snapshot (migration 0062): entered unit context, all null = base. */
  uomConversionId?: number | null | undefined;
  enteredQuantity?: number | null | undefined;
  enteredUnitPrice?: number | null | undefined;
  conversionFactor?: number | null | undefined;
}

/**
 * Per-delivery audit rows (migration 0052). Rejected goods exist only
 * here — they never reach batches, stock, or movements.
 */
export async function insertReceivingRecords(
  tx: DbTransaction,
  businessId: number,
  records: ReceivingRecordInput[],
) {
  if (records.length === 0) return [];
  return tx
    .insert(purchaseReceivingRecords)
    .values(
      records.map((record) => ({
        businessId,
        purchaseId: record.purchaseId,
        purchaseItemId: record.purchaseItemId,
        variantId: record.variantId,
        locationId: record.locationId,
        deliveredQuantity: record.acceptedQuantity + record.rejectedQuantity,
        acceptedQuantity: record.acceptedQuantity,
        rejectedQuantity: record.rejectedQuantity,
        unitCost: record.unitCost,
        currency: record.currency,
        rejectionCategory: record.rejectionCategory ?? null,
        rejectionReason: record.rejectionReason ?? null,
        overReceived: record.overReceived,
        approvalReason: record.approvalReason ?? null,
        receivedByUserId: record.receivedByUserId,
        approvedByUserId: record.approvedByUserId ?? null,
        uomConversionId: record.uomConversionId ?? null,
        enteredQuantity: record.enteredQuantity ?? null,
        enteredUnitPrice: record.enteredUnitPrice ?? null,
        conversionFactor: record.conversionFactor ?? null,
      })),
    )
    .returning({ id: purchaseReceivingRecords.id, purchaseItemId: purchaseReceivingRecords.purchaseItemId });
}

/**
 * Payable value of the ordered units received so far, including their share of
 * invoice discounts, tax and shipping.
 */
export async function getPurchaseReceivedAmountInTx(
  tx: DbTransaction,
  businessId: number,
  purchaseId: number,
): Promise<number> {
  return (await getPurchaseReceivedAmountsInTx(tx, businessId, [purchaseId])).get(purchaseId) ?? 0;
}

export async function getPurchaseReceivedAmountsInTx(
  tx: DbTransaction,
  businessId: number,
  purchaseIds: number[],
) {
  if (purchaseIds.length === 0) return new Map<number, number>();
  const purchaseRows = await tx
    .select({
      id: purchases.id,
      discount: purchases.discount,
      tax: purchases.tax,
      shippingCost: purchases.shippingCost,
    })
    .from(purchases)
    .where(
      and(inArray(purchases.id, purchaseIds), eq(purchases.businessId, businessId)),
    );

  const items = await tx.select({
    purchaseId: purchaseItems.purchaseId,
    quantity: purchaseItems.quantity,
    receivedQuantity: purchaseItems.receivedQuantity,
    cancelledQuantity: purchaseItems.cancelledQuantity,
    unitCost: purchaseItems.unitCost,
    originalTotal: originalLineTotal,
    receiptCostAdjustment,
  }).from(purchaseItems).where(and(
    eq(purchaseItems.businessId, businessId), inArray(purchaseItems.purchaseId, purchaseIds),
  ));
  const itemsByPurchase = new Map<number, typeof items>();
  for (const item of items) {
    const group = itemsByPurchase.get(item.purchaseId) ?? [];
    group.push(item);
    itemsByPurchase.set(item.purchaseId, group);
  }
  return new Map(purchaseRows.map((purchase) => {
    const lineItems = itemsByPurchase.get(purchase.id) ?? [];
    return [purchase.id, invoiceAdjustedReceivedAmount({
      lineItems,
      orderDiscount: Number(purchase.discount),
      orderTax: Number(purchase.tax),
      shippingCost: Number(purchase.shippingCost),
    })];
  }));
}
export async function updatePurchase(
  tx: DbTransaction,
  newStatus: "received" | "partially_received",
  updatedPaidAmount: number,
  updatedDueAmount: number,
  paymentStatus: "paid" | "unpaid" | "partial",
  totals: { subtotal: number; totalAmount: number },
  businessId: number,
  purchaseId: number,
) {
  await tx
    .update(purchases)
    .set({
      status: newStatus,
      ...totals,

      paidAmount: updatedPaidAmount,
      dueAmount: updatedDueAmount,

      paymentStatus,

      updatedAt: new Date(),
    })
    .where(
      and(
        eq(purchases.id, purchaseId),
        eq(purchases.businessId, businessId),
      ),
    );
}
export async function insertPurchasePayments(
  tx: DbTransaction,
  businessId: number,
  purchaseId: number,
  paymentMethod: "cash" | "bank_transfer" | "cheque" | "card" | "other",
  newPaymentAmount: number,
  paymentNotes: string | undefined,
  externalReference?: string,
  storePaymentTime?:Date,
): Promise<number | null> {
  const [payment] = await tx
    .insert(purchasePayments)
    .values({
      businessId,
      purchaseId,
      method: paymentMethod,
      amount: newPaymentAmount,
      notes: paymentNotes,
      externalReference: externalReference ?? null,
      paymentDate: storePaymentTime??new Date(),
    })
    .returning({ id: purchasePayments.id });
  return payment?.id ?? null;
}
