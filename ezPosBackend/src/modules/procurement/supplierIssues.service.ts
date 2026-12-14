import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/schema/index.js";
import { supplierIssues, supplierIssueEvents, type SupplierIssueLinks } from "../../db/schema/supplierRisk.js";
import { recordAuditInTx, type DbLike, type Tx } from "../../services/audit.js";
import { sha256OfJson } from "../../utils/canonicalJson.js";
import { BadRequestError, ConflictError, NotFoundError } from "../../utils/handleError.js";
import { catalogId } from "./supplierCatalog.schema.js";
import { getSupplierContext, type SupplierActor, type SupplierScope } from "./supplierFinance.service.js";

export const issueCategories = ["late_delivery", "missing_quantity", "incorrect_product", "damaged_product",
  "manufacturing_defect", "incorrect_invoice", "price_discrepancy", "missing_credit", "warranty_claim", "payment_dispute", "other"] as const;
export const issueStatuses = ["open", "reported", "awaiting_response", "in_review", "replacement_agreed", "credit_agreed", "resolved", "closed_without_resolution"] as const;
const resolutionKinds = ["replacement", "supplier_credit", "supplier_refund", "purchase_correction", "write_off", "other"] as const;
const issueCauses = z.enum(["undetermined", "supplier", "internal", "shared", "external"]);
export const moneyInput = z.number().min(0).max(999999999999.99)
  .refine((num) => Math.round(num * 100) / 100 === num, "Use up to two decimal places.");

const issueLinks = z.strictObject({
  purchaseItemId: catalogId.optional(), receiptId: catalogId.optional(), variantId: catalogId.optional(),
  batchId: catalogId.optional(), serialId: catalogId.optional(), discrepancyId: catalogId.optional(),
  invoiceId: catalogId.optional(), warrantyClaimId: catalogId.optional(),
}).transform((input): SupplierIssueLinks => Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)));

export const newIssueInput = z.strictObject({
  requestId: z.uuid(),
  category: z.enum(issueCategories),
  cause: issueCauses.optional(),
  title: z.string().trim().min(3).max(150),
  evidence: z.string().trim().min(3).max(2000),
  purchaseNumber: z.string().trim().min(1).max(50).nullable().default(null),
  links: issueLinks.default({}),
  quantity: z.number().positive().max(999999999.999).refine((value) => Math.round(value * 1000) / 1000 === value).nullable().default(null),
  estimatedExposure: moneyInput.nullable().default(null),
  assignedUserId: catalogId.nullable().default(null),
  targetDate: z.iso.date().nullable().default(null),
});
export const issueTransitionInput = z.strictObject({
  expectedVersion: catalogId,
  status: z.enum(issueStatuses),
  cause: issueCauses.optional(),
  note: z.string().trim().min(3).max(2000),
  assignedUserId: catalogId.nullable().optional(),
  targetDate: z.iso.date().nullable().optional(),
  resolution: z.enum(resolutionKinds).optional(),
  reference: z.strictObject({ type: z.enum(["purchase_return", "receiving_record"]), id: catalogId }).optional(),
}).refine((input) => input.status === "resolved"
  ? input.resolution !== undefined && (!input.reference ||
    (input.reference.type === "purchase_return" && input.resolution === "supplier_credit") ||
    (input.reference.type === "receiving_record" && input.resolution === "replacement"))
  : input.resolution === undefined && input.reference === undefined, "Use resolution evidence when resolving an issue.");

type IssueStatus = (typeof issueStatuses)[number];
type Issue = typeof supplierIssues.$inferSelect;
const nextStates: Record<IssueStatus, IssueStatus[]> = {
  open: ["reported", "in_review", "resolved", "closed_without_resolution"],
  reported: ["awaiting_response", "in_review", "replacement_agreed", "credit_agreed", "resolved", "closed_without_resolution"],
  awaiting_response: ["in_review", "replacement_agreed", "credit_agreed", "resolved", "closed_without_resolution"],
  in_review: ["reported", "awaiting_response", "replacement_agreed", "credit_agreed", "resolved", "closed_without_resolution"],
  replacement_agreed: ["in_review", "resolved", "closed_without_resolution"],
  credit_agreed: ["in_review", "resolved", "closed_without_resolution"],
  resolved: [],
  closed_without_resolution: [],
};

function issueScope(scope: SupplierScope) {
  return and(eq(supplierIssues.businessId, scope.businessId), eq(supplierIssues.supplierId, scope.supplierId),
    eq(supplierIssues.locationId, scope.locationId));
}

async function assignees(tx: DbLike, scope: SupplierScope, userId?: number) {
  const { rows } = await tx.execute<{ id: number; name: string }>(sql`
    SELECT DISTINCT u.id,u.full_name AS name
    FROM business_memberships m JOIN users u ON u.id=m.user_id JOIN roles role ON role.id=m.role_id
    WHERE m.business_id=${scope.businessId} AND m.status='active'
      AND (role.slug='owner' OR EXISTS (SELECT 1 FROM user_location_assignments a
        WHERE a.business_id=m.business_id AND a.user_id=m.user_id AND a.location_id=${scope.locationId}))
      ${userId === undefined ? sql`` : sql`AND u.id=${userId}`}
    ORDER BY u.full_name,u.id
  `);
  return rows;
}

async function verifyIssueLinks(tx: Tx, scope: SupplierScope, purchaseId: number | null, refs: SupplierIssueLinks) {
  const { businessId, locationId, supplierId } = scope;
  const { purchaseItemId, receiptId, variantId, batchId, serialId, discrepancyId, invoiceId, warrantyClaimId } = refs;
  if (!purchaseId && Object.keys(refs).some((link) => link !== "variantId")) throw new BadRequestError("Choose the purchase before linking its evidence.");
  const { rows: [checks] } = await tx.execute<{ valid: boolean }>(sql`
    SELECT
      (${variantId ?? null}::int IS NULL OR EXISTS (
        SELECT 1 FROM product_variants v WHERE v.business_id=${businessId} AND v.id=${variantId ?? null}
          AND (EXISTS (SELECT 1 FROM supplier_products sp WHERE sp.business_id=v.business_id AND sp.variant_id=v.id AND sp.supplier_id=${supplierId})
            OR EXISTS (SELECT 1 FROM purchase_items pi JOIN purchases p ON p.id=pi.purchase_id AND p.business_id=pi.business_id
              WHERE pi.business_id=v.business_id AND pi.variant_id=v.id AND p.supplier_id=${supplierId} AND p.location_id=${locationId}
                AND (${purchaseId}::int IS NULL OR p.id=${purchaseId})))
      ))
      AND (${purchaseItemId ?? null}::int IS NULL OR EXISTS (
        SELECT 1 FROM purchase_items i WHERE i.business_id=${businessId} AND i.id=${purchaseItemId ?? null} AND i.purchase_id=${purchaseId}
          AND (${variantId ?? null}::int IS NULL OR i.variant_id=${variantId ?? null})
      ))
      AND (${receiptId ?? null}::int IS NULL OR EXISTS (
        SELECT 1 FROM purchase_receiving_records r WHERE r.business_id=${businessId} AND r.id=${receiptId ?? null}
          AND r.purchase_id=${purchaseId} AND r.location_id=${locationId}
          AND (${purchaseItemId ?? null}::int IS NULL OR r.purchase_item_id=${purchaseItemId ?? null})
          AND (${variantId ?? null}::int IS NULL OR r.variant_id=${variantId ?? null})
      ))
      AND (${batchId ?? null}::int IS NULL OR EXISTS (
        SELECT 1 FROM inventory_batches b JOIN purchase_items i ON i.id=b.purchase_item_id AND i.business_id=b.business_id
        WHERE b.business_id=${businessId} AND b.id=${batchId ?? null} AND b.location_id=${locationId} AND i.purchase_id=${purchaseId}
          AND (${purchaseItemId ?? null}::int IS NULL OR i.id=${purchaseItemId ?? null})
          AND (${receiptId ?? null}::int IS NULL OR b.receiving_record_id=${receiptId ?? null})
          AND (${variantId ?? null}::int IS NULL OR i.variant_id=${variantId ?? null})
      ))
      AND (${serialId ?? null}::int IS NULL OR EXISTS (
        SELECT 1 FROM serial_numbers s JOIN purchase_items i ON i.id=s.purchase_item_id AND i.business_id=s.business_id
        LEFT JOIN inventory_batches b ON b.id=s.batch_id AND b.business_id=s.business_id
        WHERE s.business_id=${businessId} AND s.id=${serialId ?? null} AND s.location_id=${locationId} AND i.purchase_id=${purchaseId}
          AND (${purchaseItemId ?? null}::int IS NULL OR i.id=${purchaseItemId ?? null})
          AND (${variantId ?? null}::int IS NULL OR i.variant_id=${variantId ?? null})
          AND (${batchId ?? null}::int IS NULL OR s.batch_id=${batchId ?? null})
          AND (${receiptId ?? null}::int IS NULL OR b.receiving_record_id=${receiptId ?? null})
      ))
      AND (${discrepancyId ?? null}::int IS NULL OR EXISTS (
        SELECT 1 FROM purchase_discrepancies d JOIN purchase_items i ON i.id=d.purchase_item_id AND i.business_id=d.business_id
        WHERE d.business_id=${businessId} AND d.id=${discrepancyId ?? null} AND d.purchase_id=${purchaseId}
          AND (${purchaseItemId ?? null}::int IS NULL OR i.id=${purchaseItemId ?? null})
          AND (${receiptId ?? null}::int IS NULL OR d.receiving_record_id=${receiptId ?? null})
          AND (${variantId ?? null}::int IS NULL OR i.variant_id=${variantId ?? null})
      ))
      AND (${invoiceId ?? null}::int IS NULL OR EXISTS (
        SELECT 1 FROM supplier_invoices f WHERE f.business_id=${businessId} AND f.id=${invoiceId ?? null}
          AND f.purchase_id=${purchaseId} AND f.supplier_id=${supplierId}
      ))
      AND (${warrantyClaimId ?? null}::int IS NULL OR EXISTS (
        SELECT 1 FROM supplier_warranty_claims claim WHERE claim.business_id=${businessId} AND claim.id=${warrantyClaimId ?? null}
          AND claim.location_id=${locationId} AND claim.purchase_id=${purchaseId} AND claim.supplier_id=${supplierId}
          AND (${variantId ?? null}::int IS NULL OR claim.variant_id=${variantId ?? null})
      )) AS valid
  `);
  if (!checks?.valid) throw new BadRequestError("A supporting record does not match this supplier, purchase, or location.");
}

export function createSupplierIssue(scope: SupplierActor, input: z.infer<typeof newIssueInput>) {
  return db.transaction(async (tx) => {
    const { currency } = await getSupplierContext(tx, scope);
    const hash = sha256OfJson(input);
    const { businessId, locationId, supplierId, actorUserId } = scope;
    const [prior] = await tx.select().from(supplierIssues)
      .where(and(eq(supplierIssues.businessId, businessId), eq(supplierIssues.requestId, input.requestId)));
    function replay(issue: Issue) {
      if (issue.requestHash !== hash || issue.supplierId !== supplierId || issue.locationId !== locationId || issue.createdBy !== actorUserId) {
        throw new ConflictError("This issue request was already used.");
      }
      return { issue, replayed: true };
    }
    if (prior) return replay(prior);
    const { purchaseNumber, ...details } = input;
    let purchaseId: number | null = null;
    let issueCurrency = currency;
    if (purchaseNumber !== null) {
      const { rows: [purchase] } = await tx.execute<{ id: number; currency: string | null }>(sql`
        SELECT id,currency FROM purchases WHERE business_id=${businessId} AND supplier_id=${supplierId}
          AND location_id=${locationId} AND purchase_order_number=${purchaseNumber}
      `);
      if (!purchase) throw new NotFoundError("Supplier purchase not found at this location.");
      purchaseId = purchase.id;
      issueCurrency = purchase.currency ?? currency;
    }
    await verifyIssueLinks(tx, scope, purchaseId, input.links);
    if (input.assignedUserId !== null && !(await assignees(tx, scope, input.assignedUserId)).length) {
      throw new BadRequestError("Choose an employee assigned to this location.");
    }
    const [issue] = await tx.insert(supplierIssues).values({ ...details, purchaseId, businessId, locationId, supplierId,
      currency: issueCurrency, createdBy: actorUserId, requestHash: hash })
      .onConflictDoNothing({ target: [supplierIssues.businessId, supplierIssues.requestId] }).returning();
    if (!issue) {
      const [existing] = await tx.select().from(supplierIssues)
        .where(and(eq(supplierIssues.businessId, businessId), eq(supplierIssues.requestId, input.requestId)));
      return replay(existing!);
    }
    await tx.insert(supplierIssueEvents).values({ businessId, issueId: issue.id, version: 1, status: "open",
      note: input.evidence, cause: issue.cause, assignedUserId: issue.assignedUserId, targetDate: issue.targetDate, actorId: actorUserId });
    await recordAuditInTx(tx, { businessId, locationId, actorUserId, action: "supplier.issue.created",
      entityType: "supplier_issue", entityId: issue.id, metadata: { supplierId, purchaseId, category: issue.category, cause: issue.cause } });
    return { issue, replayed: false };
  });
}

async function resolveEvidence(tx: Tx, scope: SupplierScope, issue: Issue, reference: NonNullable<z.infer<typeof issueTransitionInput>["reference"]>) {
  if (issue.purchaseId === null) throw new BadRequestError("Link a purchase before recording its resolution evidence.");
  if (reference.type === "receiving_record") {
    if (issue.links.receiptId === reference.id) throw new BadRequestError("Select a replacement receipt, distinct from the affected receipt.");
    const { rows: [row] } = await tx.execute(sql`
      SELECT r.id FROM purchase_receiving_records r WHERE r.business_id=${scope.businessId} AND r.location_id=${scope.locationId}
        AND r.purchase_id=${issue.purchaseId} AND r.id=${reference.id} AND r.accepted_quantity>0
        AND (${issue.links.purchaseItemId ?? null}::int IS NULL OR r.purchase_item_id=${issue.links.purchaseItemId ?? null})
        AND (${issue.links.variantId ?? null}::int IS NULL OR r.variant_id=${issue.links.variantId ?? null})
    `);
    if (!row) throw new BadRequestError("The replacement receipt must match the linked supplier purchase and item.");
    return null;
  }
  const { rows: [credit] } = await tx.execute<{ amount: number; currency: string | null }>(sql`
    SELECT r.total_amount::float8 AS amount,p.currency FROM purchase_returns r
    JOIN purchases p ON p.id=r.purchase_id AND p.business_id=r.business_id
    WHERE r.business_id=${scope.businessId} AND r.supplier_id=${scope.supplierId} AND p.location_id=${scope.locationId}
      AND (r.location_id IS NULL OR r.location_id=p.location_id)
      AND r.purchase_id=${issue.purchaseId} AND r.id=${reference.id} AND r.status='completed'
      AND ((${issue.links.purchaseItemId ?? null}::int IS NULL AND ${issue.links.variantId ?? null}::int IS NULL) OR EXISTS (
        SELECT 1 FROM purchase_return_items item JOIN purchase_items i ON i.id=item.purchase_item_id AND i.business_id=item.business_id
        WHERE item.business_id=r.business_id AND item.purchase_return_id=r.id
          AND (${issue.links.purchaseItemId ?? null}::int IS NULL OR i.id=${issue.links.purchaseItemId ?? null})
          AND (${issue.links.variantId ?? null}::int IS NULL OR i.variant_id=${issue.links.variantId ?? null})
      )) FOR UPDATE OF r
  `);
  if (!credit) throw new BadRequestError("Select a completed return for the linked supplier purchase and item.");
  if (credit.currency === null || credit.currency !== issue.currency) return null;
  const [alreadyLinked] = await tx.select({ id: supplierIssues.id }).from(supplierIssues).where(and(
    eq(supplierIssues.businessId, scope.businessId), eq(supplierIssues.resolutionRefType, reference.type),
    eq(supplierIssues.resolutionRefId, reference.id), sql`${supplierIssues.recoveredAmount} IS NOT NULL`));
  if (alreadyLinked) throw new ConflictError("That return credit is already counted on a supplier issue.");
  // An item-specific issue can cite a shared return, but only an order-level
  // issue can claim its full credit. Multi-line credits remain unattributed.
  if (issue.links.purchaseItemId || issue.links.variantId || issue.links.receiptId || issue.links.batchId || issue.links.serialId || issue.links.discrepancyId) return null;
  return credit.amount;
}

export function transitionSupplierIssue(scope: SupplierActor, id: number, input: z.infer<typeof issueTransitionInput>) {
  return db.transaction(async (tx) => {
    const where = and(issueScope(scope), eq(supplierIssues.id, id));
    const [issue] = await tx.select().from(supplierIssues).where(where).for("update");
    if (!issue) throw new NotFoundError("Supplier issue not found.");
    if (issue.version !== input.expectedVersion) throw new ConflictError("This supplier issue changed. Refresh it before updating.");
    const allowed = nextStates[issue.status as IssueStatus];
    if (!allowed.includes(input.status) && !(allowed.length && input.status === issue.status)) {
      throw new ConflictError("This status change is unavailable for the issue.");
    }
    if (input.assignedUserId && input.assignedUserId !== issue.assignedUserId && !(await assignees(tx, scope, input.assignedUserId)).length) {
      throw new BadRequestError("Choose an employee assigned to this location.");
    }
    const version = issue.version + 1;
    const closed = input.status === "resolved" || input.status === "closed_without_resolution";
    const recoveredAmount = input.reference ? await resolveEvidence(tx, scope, issue, input.reference) : null;
    const [saved] = await tx.update(supplierIssues).set({
      version, status: input.status, cause: input.cause ?? issue.cause,
      assignedUserId: input.assignedUserId === undefined ? issue.assignedUserId : input.assignedUserId,
      targetDate: input.targetDate === undefined ? issue.targetDate : input.targetDate,
      resolution: input.resolution ?? null, resolutionRefType: input.reference?.type ?? null,
      resolutionRefId: input.reference?.id ?? null, recoveredAmount, closedAt: closed ? new Date() : null, updatedAt: new Date(),
    }).where(where).returning();
    await tx.insert(supplierIssueEvents).values({ businessId: scope.businessId, issueId: id, version, status: input.status,
      note: input.note, cause: saved!.cause, assignedUserId: saved!.assignedUserId, targetDate: saved!.targetDate, actorId: scope.actorUserId });
    await recordAuditInTx(tx, { businessId: scope.businessId, locationId: scope.locationId, actorUserId: scope.actorUserId,
      action: "supplier.issue.updated", entityType: "supplier_issue", entityId: id,
      beforeState: { status: issue.status, version: issue.version, cause: issue.cause },
      afterState: { status: input.status, version, cause: saved!.cause, recoveredAmount } });
    return saved!;
  });
}

export async function readIssueSummary(tx: DbLike, scope: SupplierScope, today: string) {
  const { businessId, supplierId, locationId } = scope;
  const { rows } = await tx.execute<{
    category: string; cause: string; currency: string; open: number; overdue: number; resolved: number; closedUnresolved: number;
    resolvedHours: number; recovered: number; count: number;
  }>(sql`
    SELECT category,cause,currency,COUNT(*)::int AS count,
      COUNT(*) FILTER(WHERE closed_at IS NULL)::int AS open,
      COUNT(*) FILTER(WHERE closed_at IS NULL AND target_date<${today}::date)::int AS overdue,
      COUNT(*) FILTER(WHERE status='resolved')::int AS resolved,
      COUNT(*) FILTER(WHERE status='closed_without_resolution')::int AS "closedUnresolved",
      COALESCE(SUM(EXTRACT(epoch FROM closed_at-created_at)/3600) FILTER(WHERE status='resolved'),0)::float8 AS "resolvedHours",
      COALESCE(SUM(recovered_amount),0)::float8 AS recovered
    FROM supplier_issues WHERE business_id=${businessId} AND supplier_id=${supplierId} AND location_id=${locationId}
    GROUP BY category,cause,currency ORDER BY COUNT(*) DESC,category,cause,currency
  `);
  return rows;
}

export function listSupplierIssues(scope: SupplierScope, page: number, canAssign: boolean) {
  return db.transaction(async (tx) => {
    const { today } = await getSupplierContext(tx, scope);
    const list = await tx.select().from(supplierIssues).where(issueScope(scope)).orderBy(desc(supplierIssues.id)).limit(21).offset((page - 1) * 20);
    return { issues: list.slice(0, 20).map(({ requestHash: _hash, requestId: _request, ...issue }) => ({
      ...issue, nextStatuses: nextStates[issue.status as IssueStatus],
    })), hasNextPage: list.length > 20, assignees: canAssign ? await assignees(tx, scope) : [],
    summary: await readIssueSummary(tx, scope, today) };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export async function supplierIssueHistory(scope: SupplierScope, id: number, page: number) {
  const [issue] = await db.select({ id: supplierIssues.id }).from(supplierIssues)
    .where(and(issueScope(scope), eq(supplierIssues.id, id)));
  if (!issue) throw new NotFoundError("Supplier issue not found.");
  const rows = await db.select().from(supplierIssueEvents)
    .where(and(eq(supplierIssueEvents.businessId, scope.businessId), eq(supplierIssueEvents.issueId, id)))
    .orderBy(desc(supplierIssueEvents.version)).limit(21).offset((page - 1) * 20);
  return { events: rows.slice(0, 20), hasNextPage: rows.length > 20 };
}
