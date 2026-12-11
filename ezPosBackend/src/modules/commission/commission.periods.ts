import { and, eq, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { commissionPeriodBalances, commissionPeriodReviews, commissionPeriods, commissionPeriodStatementRows } from "../../db/schema/commission.js";
import { businesses } from "../../db/schema/businesses.js";
import { getBusinessTimezone, type DbOrTx } from "../../services/ledger.js";
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from "../../utils/handleError.js";
import { businessLocalDate } from "../../utils/money.js";
import { recordAuditInTx } from "../../services/audit.js";
import { commissionLiabilityCode } from "./commission.finance.js";

function lockPeriodWorkflow(tx: DbOrTx, businessId: number) {
  return tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`commission-periods:${businessId}`},0))`);
}

export async function getPeriodClosePolicy(businessId: number, tx: DbOrTx = db) {
  const [configuration] = await tx.select({ requiresReview: businesses.commissionCloseRequiresReview })
    .from(businesses).where(eq(businesses.id, businessId));
  if (!configuration) throw new NotFoundError("Business not found.");
  return configuration;
}

export function setPeriodClosePolicy(businessId: number, actorUserId: number, requiresReview: boolean) {
  return db.transaction(async (tx) => {
    await lockPeriodWorkflow(tx, businessId);
    const before = await getPeriodClosePolicy(businessId, tx);
    await tx.update(businesses).set({ commissionCloseRequiresReview: requiresReview }).where(eq(businesses.id, businessId));
    await recordAuditInTx(tx, { businessId, actorUserId, entityType: "business", entityId: businessId,
      action: "commission.period_policy_updated", beforeState: before, afterState: { requiresReview } });
    return { requiresReview };
  });
}

async function inspectPeriod(tx: DbOrTx, businessId: number, startOn: string, requestedEnd?: string, lockEntries = false) {
  if (!requestedEnd && !startOn.endsWith("-01")) throw new BadRequestError("Choose a month start or specify both dates.");
  const endOn = requestedEnd ?? new Date(Date.UTC(Number(startOn.slice(0, 4)), Number(startOn.slice(5, 7)), 0)).toISOString().slice(0, 10);
  if (endOn < startOn || Date.parse(endOn) - Date.parse(startOn) > 366 * 86_400_000) {
    throw new BadRequestError("A commission period must cover up to one year.");
  }
  const [overlap] = await tx.select().from(commissionPeriods).where(and(eq(commissionPeriods.businessId, businessId),
    sql`${commissionPeriods.startOn} <= ${endOn}::date AND coalesce(${commissionPeriods.endOn},${commissionPeriods.startOn}) >= ${startOn}::date`,
  )).limit(1);
  const closed = overlap?.startOn === startOn && overlap.endOn === endOn;
  const { requiresReview } = await getPeriodClosePolicy(businessId, tx);
  const timezone = await getBusinessTimezone(tx, businessId);
  const today = businessLocalDate(new Date(), timezone);
  const activity = sql`e.business_id=${businessId} AND e.created_at >= (${startOn}::date::timestamp AT TIME ZONE ${timezone})
    AND e.created_at < ((${endOn}::date + 1)::timestamp AT TIME ZONE ${timezone})`;
  if (lockEntries && !overlap) await tx.execute(sql`SELECT e.id FROM commission_entries e WHERE ${activity} ORDER BY e.id FOR UPDATE OF e`);
  const { rows: [counts] } = await tx.execute<{ entries: number; pending: number; calculated: number; holds: number;
    disputes: number; programs: number; evidenceHash: string }>(sql`
    SELECT count(*)::int AS entries,
      count(*) FILTER (WHERE e.status='pending')::int AS pending,
      count(*) FILTER (WHERE e.status='calculated')::int AS calculated,
      count(*) FILTER (WHERE EXISTS (SELECT 1 FROM commission_review_holds h
        WHERE h.business_id=e.business_id AND h.entry_id=e.id AND h.resolved_at IS NULL))::int AS holds,
      (count(*) FILTER (WHERE EXISTS (SELECT 1 FROM commission_disputes d
        WHERE d.business_id=e.business_id AND d.entry_id=e.id AND d.resolved_at IS NULL))
        + (SELECT count(*) FROM commission_disputes d JOIN sales s ON s.business_id=d.business_id AND s.id=d.sale_id
          WHERE d.business_id=${businessId} AND d.entry_id IS NULL AND d.resolved_at IS NULL
            AND s.created_at >= (${startOn}::date::timestamp AT TIME ZONE ${timezone})
            AND s.created_at < ((${endOn}::date + 1)::timestamp AT TIME ZONE ${timezone})))::int AS disputes,
      (SELECT count(*)::int FROM commission_incentives WHERE business_id=${businessId}
        AND end_on BETWEEN ${startOn}::date AND ${endOn}::date AND reconciled_at IS NULL) AS programs,
      md5(coalesce(string_agg(md5(jsonb_build_array(e.id,e.sale_id,e.salesperson_user_id,e.status,e.amount,e.recognized_amount,
        e.original_entry_id,e.liability_reduction,e.rule_id)::text), '' ORDER BY e.id),'')) AS "evidenceHash"
    FROM commission_entries e WHERE ${activity}
  `);
  if (!counts) throw new Error("Commission period checks are unavailable.");
  const { evidenceHash, ...summary } = counts;
  const reviewKey = and(eq(commissionPeriodReviews.businessId, businessId),
    eq(commissionPeriodReviews.startOn, startOn), eq(commissionPeriodReviews.endOn, endOn));
  const [review] = await tx.select().from(commissionPeriodReviews).where(reviewKey);
  const blockers = [];
  if (endOn >= today) blockers.push("Close only completed commission periods.");
  if (overlap && !closed) blockers.push("This period overlaps a closed commission period.");
  if (counts.programs) blockers.push("Reconcile commission incentives ending in this period before closing it.");
  if (counts.pending) blockers.push("Review pending commission before closing the period.");
  if (counts.holds || counts.disputes) blockers.push("Resolve commission holds and disputes in this period before closing it.");
  const currentReview = review?.evidenceHash === evidenceHash;
  const state = closed ? "closed" : blockers.length ? "open"
    : currentReview ? (review?.approvedAt ? "approved" : "under_review") : "ready_for_review";
  const canClose = !closed && !blockers.length && (!(requiresReview || review) || state === "approved");
  return { data: { startOn, endOn, summary, blockers, state, requiresReview, canClose,
    requestedBy: currentReview ? review?.requestedBy ?? null : null, approvedBy: currentReview ? review?.approvedBy ?? null : null },
  reviewKey, evidenceHash, activity };
}

export async function previewCommissionPeriod(businessId: number, startOn: string, endOn?: string) {
  return (await inspectPeriod(db, businessId, startOn, endOn)).data;
}

export function reviewCommissionPeriod(businessId: number, actorUserId: number, startOn: string, endOn: string | undefined,
  action: "request" | "approve") {
  return db.transaction(async (tx) => {
    await lockPeriodWorkflow(tx, businessId);
    const { data, reviewKey, evidenceHash } = await inspectPeriod(tx, businessId, startOn, endOn, true);
    if (data.state === "closed") throw new ConflictError("This commission period is already closed.");
    if (data.blockers.length) throw new ConflictError(data.blockers.join(" "));
    if (action === "request") {
      if (data.state !== "ready_for_review") throw new ConflictError("A review already covers the current commission evidence.");
      await tx.insert(commissionPeriodReviews).values({ businessId, startOn, endOn: data.endOn, evidenceHash, requestedBy: actorUserId })
        .onConflictDoUpdate({ target: [commissionPeriodReviews.businessId, commissionPeriodReviews.startOn, commissionPeriodReviews.endOn],
          set: { evidenceHash, requestedBy: actorUserId, requestedAt: new Date(), approvedBy: null, approvedAt: null } });
    } else {
      if (data.state !== "under_review") throw new ConflictError("Request a review for the current commission evidence first.");
      if (data.requestedBy === actorUserId) throw new ForbiddenError("Another authorized reviewer must approve the commission period.");
      await tx.update(commissionPeriodReviews).set({ approvedBy: actorUserId, approvedAt: new Date() }).where(reviewKey);
    }
    await recordAuditInTx(tx, { businessId, actorUserId, entityType: "commission_period", entityId: businessId,
      action: action === "request" ? "commission.period_review_requested" : "commission.period_review_approved",
      afterState: { startOn, endOn: data.endOn, evidenceHash, summary: data.summary } });
    return (await inspectPeriod(tx, businessId, startOn, data.endOn)).data;
  });
}

export function closeCommissionPeriod(businessId: number, actorUserId: number, startOn: string, requestedEnd?: string) {
  return db.transaction(async (tx) => {
    await lockPeriodWorkflow(tx, businessId);
    const { data, activity } = await inspectPeriod(tx, businessId, startOn, requestedEnd, true);
    const { endOn } = data;
    if (data.state === "closed") return { startOn, endOn };
    if (data.blockers.length) throw new ConflictError(data.blockers.join(" "));
    if (!data.canClose) throw new ConflictError("Complete an independent review of the current commission evidence before closing.");
    await tx.insert(commissionPeriods).values({ businessId, startOn, endOn, closedBy: actorUserId });
    await tx.execute(sql`
      INSERT INTO commission_period_statement_rows (business_id,start_on,entry_id,snapshot)
      SELECT e.business_id,${startOn}::date,e.id,jsonb_build_object('id',e.id,'saleId',e.sale_id,'userId',e.salesperson_user_id,
        'salesperson',u.full_name,'businessName',business.name,'currency',business.currency,'rule',e.rule_name_snapshot,'status',e.status,'earned',e.amount::text,
        'recognized',coalesce(e.recognized_amount,0)::text,'standalonePaid',coalesce(payments.amount,0)::text,
        'payrollAllocated',coalesce(payroll.amount,0)::text,'adjustmentOf',e.original_entry_id,'recordedAt',e.created_at)
      FROM commission_entries e JOIN users u ON u.id=e.salesperson_user_id JOIN businesses business ON business.id=e.business_id
      LEFT JOIN LATERAL (SELECT sum(p.amount-p.recovered_amount) AS amount FROM commission_settlements p
        WHERE p.business_id=e.business_id AND p.entry_id=e.id AND p.reversed_at IS NULL) payments ON true
      LEFT JOIN LATERAL (SELECT sum(p.amount) AS amount FROM commission_payroll_allocations p
        WHERE p.business_id=e.business_id AND p.entry_id=e.id AND p.approved_at IS NOT NULL AND p.released_at IS NULL) payroll ON true
      WHERE ${activity}
    `);
    await tx.execute(sql`
      WITH movements AS (
        SELECT j.entry_date,coalesce(original.id,j.id) AS source_journal,
          coalesce(original.source_type,j.source_type) AS source_type,coalesce(original.source_id,j.source_id) AS source_id,
          CASE WHEN original.id IS NOT NULL THEN -1 ELSE 1 END AS payroll_direction, sum(line.credit-line.debit) AS amount
        FROM chart_of_accounts account
        JOIN journal_entry_lines line ON line.business_id=account.business_id AND line.account_id=account.id
        JOIN journal_entries j ON j.business_id=line.business_id AND j.id=line.entry_id
        LEFT JOIN journal_entries original ON original.business_id=j.business_id AND original.id=j.reversal_of_entry_id
        WHERE account.business_id=${businessId} AND account.code=${commissionLiabilityCode}
          AND j.status IN ('posted','reversed') AND j.entry_date<=${endOn}::date
        GROUP BY j.id, original.id
      ), attributed_movements AS (
        SELECT e.salesperson_user_id AS user_id, movement.entry_date,movement.amount FROM movements movement
        LEFT JOIN commission_settlements settlement ON settlement.business_id=${businessId}
          AND movement.source_type IN ('commission_payment','commission_payment_reversal') AND settlement.id=movement.source_id
        LEFT JOIN commission_recovery_receipts recovery ON recovery.business_id=${businessId}
          AND movement.source_type='commission_payment_recovery' AND recovery.id=movement.source_id
        LEFT JOIN commission_settlements recovered ON recovered.business_id=${businessId} AND recovered.id=recovery.settlement_id
        LEFT JOIN commission_payroll_allocations reconciliation ON reconciliation.business_id=${businessId}
          AND movement.source_type='commission_payroll_reconciliation' AND reconciliation.id=movement.source_id
        JOIN commission_entries e ON e.business_id=${businessId} AND
          (e.id=coalesce(settlement.entry_id,recovered.entry_id,reconciliation.entry_id,
            CASE WHEN movement.source_type IN ('commission_accrual','commission_adjustment') THEN movement.source_id END)
           OR e.legacy_journal_id=movement.source_journal)
        WHERE movement.source_type IS DISTINCT FROM 'payroll'
        UNION ALL
        SELECT e.salesperson_user_id,movement.entry_date,-allocation.amount*movement.payroll_direction FROM movements movement
        JOIN payroll_records payroll ON payroll.business_id=${businessId} AND payroll.period_id=movement.source_id
        JOIN commission_payroll_allocations allocation ON allocation.business_id=payroll.business_id
          AND allocation.payroll_record_id=payroll.id AND allocation.approved_at IS NOT NULL
        JOIN commission_entries e ON e.business_id=allocation.business_id AND e.id=allocation.entry_id
        WHERE movement.source_type='payroll'
        UNION ALL
        SELECT DISTINCT (snapshot->>'userId')::int,${startOn}::date,0 FROM commission_period_statement_rows
        WHERE business_id=${businessId} AND start_on=${startOn}::date
      )
      INSERT INTO commission_period_balances (business_id,start_on,user_id,opening,closing,business_name,salesperson,currency)
      SELECT business.id,${startOn}::date,movement.user_id,
        coalesce(sum(movement.amount) FILTER (WHERE movement.entry_date<${startOn}::date),0),sum(movement.amount),
        business.name,u.full_name,business.currency
      FROM attributed_movements movement JOIN users u ON u.id=movement.user_id JOIN businesses business ON business.id=${businessId}
      GROUP BY business.id,movement.user_id,u.id
      HAVING sum(movement.amount)<>0 OR coalesce(sum(movement.amount) FILTER (WHERE movement.entry_date<${startOn}::date),0)<>0
        OR EXISTS (SELECT 1 FROM commission_period_statement_rows row
          WHERE row.business_id=business.id AND row.start_on=${startOn}::date AND row.snapshot->>'userId'=movement.user_id::text)
    `);
    await recordAuditInTx(tx, { businessId, actorUserId, action: "commission.period_closed", entityType: "commission_period",
      entityId: businessId, afterState: { startOn, endOn, entries: data.summary.entries, approvedBy: data.approvedBy } });
    return { startOn, endOn };
  });
}

export async function readCommissionPeriodStatement(businessId: number, startOn: string, userId?: number) {
  const [period] = await db.select().from(commissionPeriods).where(and(eq(commissionPeriods.businessId, businessId), eq(commissionPeriods.startOn, startOn)));
  if (!period) throw new NotFoundError("Closed commission period not found.");
  const [business] = await db.select({ name: businesses.name, currency: businesses.currency }).from(businesses).where(eq(businesses.id, businessId));
  if (!business) throw new NotFoundError("Business not found.");
  const rows = await db.select({ snapshot: commissionPeriodStatementRows.snapshot }).from(commissionPeriodStatementRows)
    .where(and(eq(commissionPeriodStatementRows.businessId, businessId), eq(commissionPeriodStatementRows.startOn, startOn),
      userId === undefined ? undefined : sql`${commissionPeriodStatementRows.snapshot}->>'userId'=${String(userId)}`))
    .orderBy(commissionPeriodStatementRows.entryId);
  const balances = await db.select().from(commissionPeriodBalances).where(and(eq(commissionPeriodBalances.businessId, businessId),
    eq(commissionPeriodBalances.startOn, startOn), userId === undefined ? undefined : eq(commissionPeriodBalances.userId, userId)))
    .orderBy(commissionPeriodBalances.userId);
  const header = rows[0]?.snapshot ?? balances[0];
  return { reference: `COM-${businessId}-${startOn}-${userId ?? "ALL"}`,
    business: { name: String(header?.businessName ?? business.name), currency: String(header?.currency ?? business.currency) }, startOn, endOn: period.endOn, closedAt: period.closedAt,
    rows: rows.map(({ snapshot }) => snapshot),
    balances: balances.map(({ userId, salesperson, opening, closing }) => ({ userId, salesperson, opening, closing })) };
}

export function renderCommissionPeriodStatement(statement: Awaited<ReturnType<typeof readCommissionPeriodStatement>>) {
  const escape = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character]!);
  const cells = statement.rows.map((row) => `<tr>${[row.id, row.saleId, row.rule, row.status, row.earned, row.recognized, row.standalonePaid,
    row.payrollAllocated].map((value) => `<td>${escape(value)}</td>`).join("")}</tr>`).join("");
  return `<!doctype html><html><head><meta charset="utf-8"><title>Commission statement</title><style>
    @page{size:A4 landscape;margin:14mm}body{font:12px system-ui,"Noto Sans Bengali",sans-serif;color:#111827}
    table{border-collapse:collapse;width:100%}th,td{padding:7px;border-bottom:1px solid #d1d5db;text-align:left}thead{display:table-header-group}tr{break-inside:avoid}
  </style></head><body><h1>Commission statement</h1><p>${escape(statement.business.name)} · ${escape(statement.rows[0]?.salesperson ?? statement.balances[0]?.salesperson)}</p>
    <p>${escape(statement.reference)} · ${escape(statement.startOn)} to ${escape(statement.endOn)} · All amounts in ${escape(statement.business.currency)}</p>
    ${statement.balances.map((row) => `<p>${escape(row.salesperson)} · Opening commission payable ${escape(row.opening)} · Closing commission payable ${escape(row.closing)}</p>`).join("")}
    <table><thead><tr>${["Entry", "Sale", "Plan", "Status", "Earning or adjustment", "Approved", "Standalone paid", "Payroll allocated"]
      .map((name) => `<th>${name}</th>`).join("")}</tr></thead><tbody>${cells}</tbody></table></body></html>`;
}
