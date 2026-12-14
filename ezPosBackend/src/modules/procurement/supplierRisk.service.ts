import { and, eq, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { supplierRiskSettings } from "../../db/schema/supplierRisk.js";
import { recordAuditInTx, type DbLike } from "../../services/audit.js";
import { notifyInTx } from "../../services/notifications.js";
import { publishRealtime } from "../realtime/realtime.service.js";
import { BadRequestError } from "../../utils/handleError.js";
import { addCalendarDays, readSupplierDelivery } from "./supplierDelivery.service.js";
import { readSupplierDependency } from "./supplierDependency.service.js";
import { getSupplierContext, readOverduePayables, readSupplierCredit, type SupplierActor, type SupplierScope } from "./supplierFinance.service.js";
import { readIssueSummary } from "./supplierIssues.service.js";
import { readQuality, readScoreSettings } from "./supplierScorecard.service.js";

const defaultPolicy = { enabled: false, concentrationPercent: 50, creditWarningPercent: 80 };
type Policy = typeof defaultPolicy;
type RiskAccess = { payments: boolean; credit: boolean; issues: boolean };
type RequestedPeriod = { from?: string | undefined; to?: string | undefined };
type Risk = {
  code: string; kind: "supplier_risk" | "supplier_issue_risk" | "supplier_payment_risk" | "supplier_credit_risk";
  severity: "info" | "low" | "medium" | "high" | "critical";
  title: string; value: number; threshold: number; unit: "percent" | "orders" | "variants" | "issues" | "currency";
  confidence: "preliminary" | "established"; basis: string; action: string; evidenceIds: number[];
};
const allRiskAccess = { payments: true, credit: true, issues: true };

export async function readSupplierRiskSettings(tx: DbLike, businessId: number): Promise<Policy> {
  const [row] = await tx.select({ enabled: supplierRiskSettings.enabled, concentrationPercent: supplierRiskSettings.concentrationPercent,
    creditWarningPercent: supplierRiskSettings.creditWarningPercent }).from(supplierRiskSettings)
    .where(eq(supplierRiskSettings.businessId, businessId));
  return row ?? defaultPolicy;
}

export function saveSupplierRiskSettings(scope: SupplierActor, input: Policy) {
  return db.transaction(async (tx) => {
    await tx.insert(supplierRiskSettings).values({ businessId: scope.businessId, ...input })
      .onConflictDoUpdate({ target: supplierRiskSettings.businessId, set: { ...input, lastEvaluatedOn: null } });
    await recordAuditInTx(tx, { businessId: scope.businessId, locationId: scope.locationId, actorUserId: scope.actorUserId,
      entityId: scope.businessId, entityType: "supplier_risk_settings", action: "supplier.risk_settings.updated", afterState: input });
    return input;
  });
}

async function calculateSupplierRisk(tx: DbLike, scope: SupplierScope, access: RiskAccess, requestedPeriod: RequestedPeriod) {
  const supplier = await getSupplierContext(tx, scope);
  const to = requestedPeriod.to ?? supplier.today;
  const from = requestedPeriod.from ?? addCalendarDays(to, -89);
  if (to > supplier.today || from > to || from < addCalendarDays(to, -365)) {
    throw new BadRequestError("Select a period of up to 366 days ending today or earlier.");
  }
  const period = { from, to, today: supplier.today };
  const policy = await readSupplierRiskSettings(tx, scope.businessId);
  const dependency = await readSupplierDependency(tx, scope, period, supplier.currency);
  const scoreSettings = await readScoreSettings(tx, scope.businessId);
  const delivery = await readSupplierDelivery(tx, scope, period, scoreSettings.lateToleranceDays);
  const quality = await readQuality(tx, scope, period);
  const risks: Risk[] = [];
  if (dependency.spend.share !== null && dependency.spend.share >= policy.concentrationPercent) {
    risks.push({ code: "spend_concentration", kind: "supplier_risk", severity: dependency.spend.share >= 80 ? "high" : "medium",
      title: "High supplier spend concentration", value: dependency.spend.share, threshold: policy.concentrationPercent, unit: "percent",
      confidence: dependency.spend.sampleOrders >= 10 ? "established" : "preliminary",
      basis: `Share of net completed supplier purchases across ${dependency.spend.sampleOrders} eligible orders at this location.`,
      action: "Review your sourcing strategy and validate an alternate supplier.", evidenceIds: [] });
  }
  if (dependency.soleSourceVariants > 0) {
    risks.push({ code: "sole_source", kind: "supplier_risk", severity: "medium",
      title: "Variants with one catalog supplier", value: dependency.soleSourceVariants, threshold: 1, unit: "variants",
      confidence: "preliminary", basis: "Only one active supplier is listed in the catalog for these variants at this location.",
      action: "Check listed alternatives or document why exclusive sourcing is appropriate.",
      evidenceIds: dependency.variants.filter((variant) => variant.activeSources === 1 && variant.focalEligible).map((variant) => variant.variantId) });
  }
  if (delivery.overdueOpen > 0) {
    risks.push({ code: "open_delivery_overdue", kind: "supplier_risk", severity: "high",
      title: "Open deliveries past the original promise", value: delivery.overdueOpen, threshold: 1, unit: "orders",
      confidence: "established", basis: "Open POs with a supplier-confirmed original date past the configured delivery tolerance.",
      action: "Confirm the remaining quantity and check supply coverage.",
      evidenceIds: delivery.recentOrders.filter((order) => order.overdue).map((order) => order.purchaseId) });
  }
  if (quality.attributableReceipts >= 3 && quality.meanVariantDefectRate !== null && quality.meanVariantDefectRate >= 5) {
    risks.push({ code: "verified_defect_rate", kind: "supplier_risk", severity: "medium", title: "Elevated verified supplier defects",
      value: quality.meanVariantDefectRate, threshold: 5, unit: "percent",
      confidence: quality.attributableReceipts >= 10 && (quality.attributionCoverage ?? 0) >= 50 ? "established" : "preliminary",
      basis: `Mean verified defect rate by variant from ${quality.attributableReceipts} attributable receipt inspections.`,
      action: "Review documented defects and discuss corrective action with the supplier.",
      evidenceIds: quality.variants.filter((variant) => variant.supplierDefects > 0).map((variant) => variant.variantId) });
  }
  if (access.issues) {
    const issues = await readIssueSummary(tx, scope, supplier.today);
    const overdue = issues.reduce((total, row) => total + row.overdue, 0);
    if (overdue > 0) {
      risks.push({ code: "issues_overdue", kind: "supplier_issue_risk", severity: "medium", title: "Supplier issues past the resolution target",
        value: overdue, threshold: 1, unit: "issues", confidence: "established",
        basis: "Active issues with a documented resolution target that has passed, regardless of recorded cause.",
        action: "Review the recorded cause and follow up with the assigned employee or supplier.", evidenceIds: [] });
    }
  }
  if (access.payments) {
    const overdue = await readOverduePayables(tx, scope, supplier.currency, supplier.today);
    if (overdue.orders > 0) {
      risks.push({ code: "buyer_payment_overdue", kind: "supplier_payment_risk", severity: "high", title: "Your overdue supplier payments",
        value: overdue.orders, threshold: 1, unit: "orders", confidence: "established",
        basis: "Open operational payables with reliably matched and reviewed contractual due dates.",
        action: "Review the payable and plan settlement through Due Management.", evidenceIds: [] });
    }
  }
  if (access.credit) {
    const credit = await readSupplierCredit(tx, scope, supplier.currency);
    if (credit.utilization !== null && credit.utilization >= policy.creditWarningPercent) {
      risks.push({ code: "buyer_credit_utilization", kind: "supplier_credit_risk", severity: credit.utilization > 100 ? "critical" : "high",
        title: "Your supplier credit utilization is high", value: credit.utilization, threshold: policy.creditWarningPercent,
        unit: "percent", confidence: "established", basis: "Business-wide positive received balances in the credit limit currency.",
        action: "Confirm credit with the supplier before committing additional purchases.", evidenceIds: [] });
    } else if (credit.aboveLimit !== null && credit.aboveLimit > 0 && credit.limit !== null) {
      risks.push({ code: "buyer_credit_above_limit", kind: "supplier_credit_risk", severity: "critical",
        title: "Recorded received exposure exceeds your supplier credit limit", value: credit.exposure, threshold: credit.limit,
        unit: "currency", confidence: "preliminary", basis: "Confirmed received balances alone exceed the recorded credit limit.",
        action: "Verify the supplier limit and review outstanding commitments.", evidenceIds: [] });
    }
  }
  return { supplierName: supplier.name, period, currency: supplier.currency, policy, dependency, risks };
}

export function getSupplierRisk(scope: SupplierScope, access: RiskAccess, period: RequestedPeriod) {
  return db.transaction((tx) => calculateSupplierRisk(tx, scope, access, period), { isolationLevel: "repeatable read", accessMode: "read only" });
}

async function persistRiskAlerts(tx: DbLike, scope: SupplierScope, report: Awaited<ReturnType<typeof calculateSupplierRisk>>) {
  let created = 0;
  const currentDay = new Date(`${report.period.today}T00:00:00Z`).getUTCDay();
  const week = addCalendarDays(report.period.today, -((currentDay + 6) % 7));
  for (const risk of report.risks) {
    const locationId = risk.kind === "supplier_credit_risk" ? null : scope.locationId;
    const id = await notifyInTx(tx, {
      businessId: scope.businessId, kind: risk.kind,
      severity: risk.severity === "critical" ? "critical" : risk.severity === "low" || risk.severity === "info" ? "info" : "warning",
      title: `${risk.title} · ${report.supplierName}`.slice(0, 120),
      body: risk.action,
      payload: { locationId, supplierId: scope.supplierId, rule: risk.code, metric: risk.value, threshold: risk.threshold,
        unit: risk.unit, currency: report.currency, confidence: risk.confidence, from: report.period.from, to: report.period.to },
      dedupeKey: `supplier-risk:${locationId ?? "business"}:${scope.supplierId}:${risk.code}:${week}`, dedupeWindow: "exact",
    }, false);
    if (id !== null) created++;
  }
  return created;
}

export async function checkSupplierRisk(scope: SupplierScope, access: RiskAccess) {
  const report = await getSupplierRisk(scope, access, {});
  const created = await db.transaction((tx) => persistRiskAlerts(tx, scope, report));
  if (created) publishRealtime(scope.businessId, null, { kind: "notification.created" });
  return { created };
}

export async function runSupplierRiskSweep(businessId?: number) {
  const { rows: businesses } = await db.execute<{ businessId: number; today: string }>(sql`
    SELECT b.id AS "businessId",(now() AT TIME ZONE b.timezone)::date::text AS today
    FROM supplier_risk_settings settings JOIN businesses b ON b.id=settings.business_id
    WHERE settings.enabled AND b.status='active'
      AND (settings.last_evaluated_on IS NULL OR settings.last_evaluated_on<(now() AT TIME ZONE b.timezone)::date)
      ${businessId === undefined ? sql`` : sql`AND b.id=${businessId}`}
    ORDER BY settings.last_evaluated_on NULLS FIRST,b.id
  `);
  for (const business of businesses) {
    try {
      const created = await db.transaction(async (tx) => {
        const { rows: [lock] } = await tx.execute<{ held: boolean }>(sql`
          SELECT pg_try_advisory_xact_lock(483119,${business.businessId}) AS held
        `);
        if (!lock?.held) return 0;
        const [settings] = await tx.select().from(supplierRiskSettings)
          .where(and(eq(supplierRiskSettings.businessId, business.businessId), eq(supplierRiskSettings.enabled, true))).for("update");
        if (!settings || settings.lastEvaluatedOn === business.today) return 0;
        const { rows: scopes } = await tx.execute<{ supplierId: number; locationId: number }>(sql`
          WITH focus AS (
            SELECT p.supplier_id,p.location_id FROM purchases p WHERE p.business_id=${business.businessId} AND p.supplier_id IS NOT NULL
              AND (p.due_amount>0 OR p.purchase_date>=now()-interval '90 days')
            UNION
            SELECT supplier_id,location_id FROM supplier_issues WHERE business_id=${business.businessId} AND closed_at IS NULL
            UNION
            SELECT supplier_id,location_id FROM supplier_service_locations WHERE business_id=${business.businessId}
          )
          SELECT f.supplier_id AS "supplierId",f.location_id AS "locationId" FROM focus f
          JOIN locations l ON l.id=f.location_id AND l.business_id=${business.businessId} AND l.status='active'
          ORDER BY f.location_id,f.supplier_id
        `);
        let written = 0;
        const checkedCredit = new Set<number>();
        for (const candidate of scopes) {
          const scope = { businessId: business.businessId, ...candidate };
          const report = await calculateSupplierRisk(tx, scope, { ...allRiskAccess, credit: !checkedCredit.has(candidate.supplierId) }, {});
          written += await persistRiskAlerts(tx, scope, report);
          checkedCredit.add(candidate.supplierId);
        }
        await tx.update(supplierRiskSettings).set({ lastEvaluatedOn: business.today })
          .where(eq(supplierRiskSettings.businessId, business.businessId));
        return written;
      });
      if (created) publishRealtime(business.businessId, null, { kind: "notification.created" });
    } catch (error) {
      console.error("Supplier risk sweep failed", { businessId: business.businessId, error });
    }
  }
}
