import { and, desc, eq, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/schema/index.js";
import { supplierInvoices, supplierInvoiceLines, type InvoiceMatchEvidence } from "../../db/schema/financialLoss.js";
import { purchases } from "../../db/schema/purchases.js";
import { purchaseItems } from "../../db/schema/purchaseItems.js";
import { assertLocationInScope } from "../../middleware/location.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { BadRequestError, ConflictError, NotFoundError } from "../../utils/handleError.js";
import { roundMoney } from "../../utils/roundMoney.js";
import { financialLossPolicy, requireFinancialApproval } from "../finance/financialLossPolicy.js";

const money = z.number().min(0).max(99_999_999).refine((amount) => roundMoney(amount) === amount);
const decimals = (value: number, factor: number) => Math.round(value * factor) / factor === value;
export const supplierInvoiceInput = z.strictObject({
  invoiceNumber: z.string().trim().min(1).max(120), invoiceDate: z.iso.date(),
  dueDate: z.iso.date().optional(),
  dueDateEvidence: z.string().trim().min(3).max(500).optional(),
  orderDiscount: money.default(0), orderTax: money.default(0), freight: money.default(0), invoicedTotal: money,
  lines: z.array(z.strictObject({
    purchaseItemId: z.number().int().positive(),
    quantity: z.number().positive().max(999_999_999).refine((qty) => decimals(qty, 1000)),
    unitPrice: z.number().min(0).max(99_999_999).refine((price) => decimals(price, 1_000_000)),
    discount: money.default(0), tax: money.default(0),
  })).min(1).max(500),
}).refine(({ invoiceDate, dueDate, dueDateEvidence }) =>
  dueDate === undefined ? dueDateEvidence === undefined : dueDate >= invoiceDate && dueDateEvidence !== undefined,
"Provide a contractual due date on or after the invoice date and its evidence.");
type InvoiceInput = z.infer<typeof supplierInvoiceInput>;
type Purchase = typeof purchases.$inferSelect;
type Scope = { businessId: number; actorId: number; locationIds: number[] | null };

async function getPurchase(tx: Tx, scope: Scope, purchaseId: number, forUpdate = true) {
  const query = tx.select().from(purchases)
    .where(and(eq(purchases.id, purchaseId), eq(purchases.businessId, scope.businessId)));
  const [purchase] = await (forUpdate ? query.for("update") : query);
  if (!purchase) throw new NotFoundError("Purchase order not found.");
  assertLocationInScope(purchase.locationId, scope.locationIds);
  return purchase;
}

async function matchInvoice(tx: Tx, purchase: Purchase, input: Omit<InvoiceInput, "dueDate" | "dueDateEvidence">, invoiceId?: number): Promise<InvoiceMatchEvidence> {
  const policy = (await financialLossPolicy(purchase.businessId, tx))?.invoiceMatching;
  const items = await tx.select({
    id: purchaseItems.id, quantity: purchaseItems.quantity, unitCost: purchaseItems.unitCost,
    cancelled: purchaseItems.cancelledQuantity, tax: purchaseItems.tax, discount: purchaseItems.discount,
    accepted: sql<number>`coalesce((SELECT sum(r.accepted_quantity)
      FROM purchase_receiving_records r WHERE r.business_id = purchase_items.business_id AND r.purchase_item_id = purchase_items.id), 0)::float8`,
    receivedUnitCost: sql<number | null>`(SELECT sum(r.accepted_quantity * r.unit_cost) / nullif(sum(r.accepted_quantity), 0)
      FROM purchase_receiving_records r WHERE r.business_id = purchase_items.business_id AND r.purchase_item_id = purchase_items.id)::float8`,
    returned: sql<number>`coalesce((SELECT sum(r.quantity)
      FROM purchase_return_items r WHERE r.business_id = purchase_items.business_id AND r.purchase_item_id = purchase_items.id), 0)::float8`,
  }).from(purchaseItems).where(and(eq(purchaseItems.businessId, purchase.businessId), eq(purchaseItems.purchaseId, purchase.id)));
  const existing = await tx.select({
    itemId: supplierInvoiceLines.purchaseItemId, quantity: sql<number>`sum(${supplierInvoiceLines.quantity})::float8`,
  }).from(supplierInvoiceLines)
    .innerJoin(supplierInvoices, and(eq(supplierInvoices.id, supplierInvoiceLines.invoiceId), eq(supplierInvoices.businessId, supplierInvoiceLines.businessId)))
    .where(and(eq(supplierInvoices.businessId, purchase.businessId), eq(supplierInvoices.purchaseId, purchase.id),
      isNull(supplierInvoices.voidedAt), invoiceId === undefined ? undefined : ne(supplierInvoices.id, invoiceId)))
    .groupBy(supplierInvoiceLines.purchaseItemId);
  const others = new Map(existing.map((row) => [row.itemId, row.quantity]));
  const byId = new Map(items.map((item) => [item.id, item]));
  const ids = input.lines.map((line) => line.purchaseItemId);
  if (new Set(ids).size !== ids.length || ids.some((id) => !byId.has(id))) {
    throw new BadRequestError("Each invoice line must reference a distinct item from this purchase order.");
  }
  const issues: InvoiceMatchEvidence["issues"] = [];
  function flag(code: string, expected: number, actual: number, tolerance: number, purchaseItemId?: number, ceiling = false) {
    const delta = actual - expected;
    if ((ceiling ? delta : Math.abs(delta)) > tolerance + 0.00000001) {
      issues.push({ code, expected, actual, tolerance, ...(purchaseItemId !== undefined && { purchaseItemId }) });
    }
  }

  let orderedNet = 0;
  let verifiedNet = 0;
  let inputNet = 0;
  const orderBasis = items.reduce((sum, item) => sum + Math.max(0, item.quantity * item.unitCost - item.discount + item.tax), 0);
  for (const line of [...input.lines].sort((a, b) => a.purchaseItemId - b.purchaseItemId)) {
    const item = byId.get(line.purchaseItemId)!;
    const prior = others.get(item.id) ?? 0;
    const verified = Math.max(0, item.accepted - item.returned - prior);
    const ordered = Math.max(0, item.quantity - item.cancelled - prior);
    const lineValue = roundMoney(line.quantity * line.unitPrice - line.discount + line.tax);
    if (line.discount > roundMoney(line.quantity * line.unitPrice)) throw new BadRequestError("Invoice line discount exceeds its value.");
    flag("quantity_over_order", ordered, line.quantity, policy?.quantity ?? 0, item.id, true);
    flag("quantity_over_verified_receipt", verified, line.quantity, policy?.quantity ?? 0, item.id, true);
    flag("unit_price_difference", item.unitCost, line.unitPrice, policy?.unitPrice ?? 0, item.id);
    if (item.receivedUnitCost !== null) flag("receipt_unit_price_difference", item.receivedUnitCost, line.unitPrice,
      policy?.unitPrice ?? 0, item.id);
    flag("line_tax_difference", roundMoney(item.tax * line.quantity / item.quantity), line.tax, policy?.tax ?? 0.01, item.id);
    const orderUnitNet = item.unitCost + (item.tax - item.discount) / item.quantity;
    orderedNet += Math.max(0, line.quantity * orderUnitNet);
    verifiedNet += Math.max(0, Math.min(line.quantity, verified) * ((item.receivedUnitCost ?? item.unitCost) + (item.tax - item.discount) / item.quantity));
    inputNet += lineValue;
  }
  if (roundMoney(input.orderDiscount) > roundMoney(inputNet)) throw new BadRequestError("Invoice discount exceeds its value.");
  const share = orderBasis > 0 ? Math.min(1, orderedNet / orderBasis) : 0;
  const charge = Number(purchase.tax) + Number(purchase.shippingCost) - Number(purchase.discount);
  const expectedTotal = roundMoney(orderedNet + charge * share);
  const verifiedTotal = roundMoney(verifiedNet + charge * (orderBasis > 0 ? Math.min(1, verifiedNet / orderBasis) : 0));
  const lineTotal = roundMoney(inputNet + input.orderTax + input.freight - input.orderDiscount);
  flag("header_tax_difference", roundMoney(Number(purchase.tax) * share), input.orderTax, policy?.tax ?? 0.01);
  flag("freight_difference", roundMoney(Number(purchase.shippingCost) * share), input.freight, policy?.freight ?? 0.01);
  flag("invoice_arithmetic_difference", lineTotal, input.invoicedTotal, policy?.total ?? 0.01);
  flag("purchase_value_difference", expectedTotal, input.invoicedTotal, policy?.total ?? 0.01);
  return { issues, expectedTotal, verifiedTotal, invoicedTotal: input.invoicedTotal };
}

const getLines = (tx: Tx, businessId: number, invoiceId: number) => tx.select({
  purchaseItemId: supplierInvoiceLines.purchaseItemId, quantity: supplierInvoiceLines.quantity, unitPrice: supplierInvoiceLines.unitPrice,
  discount: supplierInvoiceLines.discount, tax: supplierInvoiceLines.tax,
}).from(supplierInvoiceLines).where(and(eq(supplierInvoiceLines.businessId, businessId), eq(supplierInvoiceLines.invoiceId, invoiceId)));

export function listSupplierInvoices(scope: Scope, purchaseId: number) {
  return db.transaction(async (tx) => {
    const purchase = await getPurchase(tx, scope, purchaseId, false);
    const rows = await tx.select().from(supplierInvoices)
      .where(and(eq(supplierInvoices.businessId, scope.businessId), eq(supplierInvoices.purchaseId, purchaseId)))
      .orderBy(desc(supplierInvoices.id)).limit(50);
    const invoices = [];
    for (const invoice of rows) {
      const lines = await getLines(tx, scope.businessId, invoice.id);
      const match = invoice.reviewedAt || invoice.voidedAt ? invoice.matchSnapshot :
        await matchInvoice(tx, purchase, { ...invoice, lines }, invoice.id);
      invoices.push({ ...invoice, lines, match });
    }
    return invoices;
  });
}

export function createSupplierInvoice(scope: Scope, purchaseId: number, input: InvoiceInput) {
  return db.transaction(async (tx) => {
    const purchase = await getPurchase(tx, scope, purchaseId);
    if (purchase.supplierId === null) throw new ConflictError("Assign a supplier before recording an invoice.");
    const match = await matchInvoice(tx, purchase, input);
    const { lines, ...header } = input;
    const [invoice] = await tx.insert(supplierInvoices).values({
      ...header, businessId: scope.businessId, supplierId: purchase.supplierId, purchaseId, createdBy: scope.actorId,
      matchSnapshot: match,
    }).onConflictDoNothing().returning();
    if (!invoice) throw new ConflictError("This invoice number is already registered for the supplier.");
    await tx.insert(supplierInvoiceLines).values(lines.map((line) => ({ ...line, invoiceId: invoice.id, businessId: scope.businessId })));
    await recordAuditInTx(tx, {
      businessId: scope.businessId, actorUserId: scope.actorId, locationId: purchase.locationId, action: "purchase.supplier_invoice_recorded",
      entityType: "supplier_invoice", entityId: invoice.id, metadata: { purchaseId, issueCount: match.issues.length },
    });
    return { ...invoice, lines, match };
  });
}

export function reviewSupplierInvoice(scope: Scope, purchaseId: number, invoiceId: number, reason: string, token?: string, voidRecord = false) {
  return db.transaction(async (tx) => {
    const purchase = await getPurchase(tx, scope, purchaseId);
    const where = and(eq(supplierInvoices.id, invoiceId), eq(supplierInvoices.purchaseId, purchaseId),
      eq(supplierInvoices.businessId, scope.businessId));
    const [invoice] = await tx.select().from(supplierInvoices).where(where).for("update");
    if (!invoice) throw new NotFoundError("Supplier invoice not found.");
    if (invoice.voidedAt || (invoice.reviewedAt && !voidRecord)) throw new ConflictError("The invoice has already been reviewed or voided.");
    const lines = await getLines(tx, scope.businessId, invoiceId);
    const match = await matchInvoice(tx, purchase, { ...invoice, lines }, invoiceId);
    if (voidRecord && invoice.reviewedAt && purchase.paidAmount > 0) {
      const [{ coverage } = { coverage: 0 }] = await tx.select({ coverage: sql<number>`coalesce(sum(invoiced_total) FILTER (WHERE reviewed_at IS NOT NULL), 0)::float8` })
        .from(supplierInvoices).where(and(eq(supplierInvoices.businessId, scope.businessId), eq(supplierInvoices.purchaseId, purchaseId),
          ne(supplierInvoices.id, invoiceId), isNull(supplierInvoices.voidedAt)));
      if (coverage < purchase.paidAmount) throw new ConflictError("This invoice supports a recorded settlement. Correct the settlement before voiding the invoice.");
    }
    const approval = voidRecord || match.issues.length > 0 ? await requireFinancialApproval(tx, {
      ...scope, locationId: purchase.locationId,
    }, "purchase.invoice_exception", { invoiceId, purchaseId, reason, match, voidRecord }, token) : null;
    if (voidRecord) {
      await tx.update(supplierInvoices).set({ voidedAt: new Date(), voidedBy: scope.actorId, voidReason: reason }).where(where);
    } else {
      await tx.update(supplierInvoices).set({ matchSnapshot: match, reviewedAt: new Date(), reviewedBy: scope.actorId,
        reviewReason: reason, reviewApprovalId: approval?.id ?? null }).where(where);
    }
    await recordAuditInTx(tx, {
      businessId: scope.businessId, actorUserId: scope.actorId, locationId: purchase.locationId,
      action: voidRecord ? "purchase.supplier_invoice_voided" : "purchase.supplier_invoice_reviewed",
      entityType: "supplier_invoice", entityId: invoiceId, approvalId: approval?.id ?? null, metadata: { reason, match },
    });
    return { invoiceId, match, voided: voidRecord };
  });
}

export function recordSupplierInvoiceDueDate(scope: Scope, purchaseId: number, invoiceId: number, dueDate: string | null, evidence: string) {
  return db.transaction(async (tx) => {
    const purchase = await getPurchase(tx, scope, purchaseId);
    const filter = and(eq(supplierInvoices.id, invoiceId), eq(supplierInvoices.purchaseId, purchaseId),
      eq(supplierInvoices.businessId, scope.businessId));
    const [invoice] = await tx.select().from(supplierInvoices).where(filter).for("update");
    if (!invoice) throw new NotFoundError("Supplier invoice not found.");
    if (invoice.voidedAt) throw new ConflictError("A void invoice cannot have a due date.");
    if (dueDate !== null && dueDate < invoice.invoiceDate) throw new BadRequestError("The due date precedes the invoice.");
    await tx.update(supplierInvoices).set({ dueDate, dueDateEvidence: dueDate === null ? null : evidence }).where(filter);
    await recordAuditInTx(tx, { businessId: scope.businessId, locationId: purchase.locationId, actorUserId: scope.actorId,
      action: "purchase.supplier_invoice_due_date", entityType: "supplier_invoice", entityId: invoiceId,
      beforeState: { dueDate: invoice.dueDate }, afterState: { dueDate }, metadata: { purchaseId } });
    return { invoiceId, dueDate };
  });
}
