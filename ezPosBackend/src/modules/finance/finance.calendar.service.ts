import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { businesses } from "../../db/schema/businesses.js";
import { locations } from "../../db/schema/locations.js";
import { expenses } from "../../db/schema/expenses.js";
import { expenseTemplates } from "../../db/schema/expenseTemplates.js";
import { paymentAccounts } from "../../db/schema/paymentAccounts.js";
import { payrollPeriods } from "../../db/schema/payrollFinance.js";
import { sales } from "../../db/schema/sales.js";
import { sslcommerzPayouts } from "../../db/schema/sslcommerzPayouts.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { getBusinessTimezone, lockPayoutReconciliation, todayForBusiness } from "../../services/ledger.js";
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from "../../utils/handleError.js";
import { businessLocalDate, decimalToMinor, formatMinor, toMoneyString } from "../../utils/money.js";
import { advancePeriod } from "../expenses/expenses.templates.service.js";
import { getPurchaseReceivedAmountsInTx } from "../purchases/receive/receive.service.js";
import { activeWriteOffTotalSql } from "./receivableWriteOffs.service.js";
import { readFinancingPortfolio } from "./finance.financing.service.js";

export const calendarKinds = ["receivable", "payable", "commitment", "recurring_expense", "payroll", "settlement", "financing"] as const;
type Kind = typeof calendarKinds[number];
type State = "open" | "partial" | "settled" | "cancelled" | "planned" | "review" | "reversed";
type AmountRow = {
  id: string;
  kind: Kind;
  sourceId: number;
  reference: string;
  title: string;
  dueDate: string | null;
  locationId: number | null;
  paymentAccountId: number | null;
  currency: string;
  total: string;
  applied: string;
  remaining: string;
  direction: "in" | "out";
  status: State;
  confidence: "confirmed" | "estimated" | "review";
  source: "sale" | "purchase" | "expense" | "template" | "payroll" | "sslcommerz" | "steadfast" | "loan";
  sourceDate?: string;
  scheduleNeedsReview?: boolean;
  note?: string;
};

export type CalendarQuery = {
  from?: string | undefined;
  to?: string | undefined;
  kind?: Kind | undefined;
  locationId?: number | undefined;
  paymentAccountId?: number | undefined;
};

export type CalendarAccess = {
  businessId: number;
  allowedLocations: number[] | null;
  canReconcile: boolean;
  includeBookedFinancing?: boolean;
};

type Window = { from: string; to: string; today: string };
const DISPLAY_LIMIT = 300;
const DAY_MS = 86_400_000;

function occurrenceAtOrAfter(start: string, target: string, frequency: string, anchor: number) {
  if (target <= start) return start;
  const date = new Date(`${start}T00:00:00Z`);
  const end = new Date(`${target}T00:00:00Z`);
  if (frequency === "weekly") {
    return new Date(date.getTime() + Math.ceil((end.getTime() - date.getTime()) / (7 * DAY_MS)) * 7 * DAY_MS)
      .toISOString().slice(0,10);
  }
  const step = frequency === "monthly" ? 1 : 12;
  const gap = (end.getUTCFullYear() - date.getUTCFullYear()) * 12 + end.getUTCMonth() - date.getUTCMonth();
  const offset = Math.floor(gap / step) * step;
  if (offset === 0) return advancePeriod(start, frequency, anchor);
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + offset + 1, 0);
  date.setUTCDate(Math.min(date.getUTCDate(), anchor));
  const candidate = date.toISOString().slice(0,10);
  return candidate >= target ? candidate : advancePeriod(candidate, frequency, anchor);
}

function byLocation(column: SQL, ids: number[] | null) {
  return ids === null ? sql`true` : ids.length === 0 ? sql`false` :
    sql`${column} in (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`;
}

function dateInWindow(column: SQL, window: Window) {
  return sql`${column} between ${window.from}::date and ${window.to}::date`;
}

function readReceivables(tx: Tx, business: number, ids: number[] | null, currency: string, timezone: string, window: Window) {
  return tx.execute<AmountRow>(sql`
    WITH due AS (
      SELECT s.*, coalesce(p.paid, 0) AS applied_payment, coalesce(r.refunded, 0) AS applied_refund,
        ${activeWriteOffTotalSql(sql`s.id`, sql`s.business_id`)} AS applied_writeoff
      FROM sales s
      LEFT JOIN LATERAL (SELECT sum(amount) AS paid FROM sale_payments WHERE business_id=s.business_id AND sale_id=s.id) p ON true
      LEFT JOIN LATERAL (SELECT sum(refund_total) AS refunded FROM sale_refunds WHERE business_id=s.business_id AND sale_id=s.id) r ON true
      WHERE s.business_id=${business} AND s.channel='pos' AND s.customer_id IS NOT NULL
        AND s.status IN ('completed', 'refunded', 'cancelled') AND ${byLocation(sql`s.location_id`, ids)}
        AND (coalesce(s.due_amount,0)>0 OR ${dateInWindow(sql`s.collection_due_date`, window)})
        AND (s.collection_due_date IS NULL OR s.collection_due_date <= ${window.to}::date)
    ), balance AS (
      SELECT *, greatest(0, coalesce(final_total,0) - applied_payment - applied_refund - applied_writeoff) AS outstanding
      FROM due
    )
    SELECT 'receivable:' || id AS id, 'receivable' AS kind, id AS "sourceId", invoice_number AS reference,
      ((purchase_date AT TIME ZONE 'UTC') AT TIME ZONE ${timezone})::date::text AS "sourceDate",
      'Customer collection' AS title, collection_due_date::text AS "dueDate", location_id AS "locationId",
      null::int AS "paymentAccountId", ${currency} AS currency, coalesce(final_total,0)::text AS total,
      (coalesce(final_total,0)-outstanding)::text AS applied,
      (CASE WHEN status='cancelled' THEN 0 ELSE outstanding END)::text AS remaining,
      'in' AS direction, 'confirmed' AS confidence, 'sale' AS source,
      CASE WHEN status='cancelled' THEN 'cancelled' WHEN outstanding=0 THEN 'settled'
        WHEN outstanding<final_total THEN 'partial' ELSE 'open' END AS status
    FROM balance WHERE outstanding>0 OR ${dateInWindow(sql`collection_due_date`, window)}
  `).then((r) => r.rows);
}

type PurchaseSource = {
  id: number; reference: string; locationId: number | null; currency: string; deliveryDate: string | null;
  dueDate: string | null; invoiceReference: string | null; approvedInvoiced: string; invoiceCount: number;
  total: string; paid: string; returned: string; cancelled: string; canHaveCommitment: boolean;
  sourceDate: string;
};

async function readPayables(tx: Tx, business: number, ids: number[] | null, currency: string, timezone: string, window: Window) {
  const { rows } = await tx.execute<PurchaseSource>(sql`
    SELECT p.id, p.purchase_order_number AS reference, p.location_id AS "locationId", coalesce(p.currency,${currency}) AS currency,
      ((p.purchase_date AT TIME ZONE 'UTC') AT TIME ZONE ${timezone})::date::text AS "sourceDate",
      p.expected_delivery_date::text AS "deliveryDate", p.total_amount::text AS total,
      coalesce(pay.amount,0)::text AS paid, coalesce(ret.amount,0)::text AS returned,
      coalesce(items.cancelled,0)::text AS cancelled, coalesce(items.pending,false) AS "canHaveCommitment",
      CASE WHEN i.dated=i.invoices AND i.distinct_dates=1 THEN i.first_date::text END AS "dueDate",
      i.reference AS "invoiceReference", coalesce(i.amount,0)::text AS "approvedInvoiced", i.invoices AS "invoiceCount"
    FROM purchases p
    LEFT JOIN LATERAL (
      SELECT count(*)::int AS invoices, count(due_date)::int AS dated, count(distinct due_date) AS distinct_dates,
        min(due_date) AS first_date, string_agg(invoice_number, ', ' ORDER BY id) AS reference, sum(invoiced_total) AS amount
      FROM supplier_invoices WHERE business_id=p.business_id AND purchase_id=p.id
        AND reviewed_at IS NOT NULL AND voided_at IS NULL
    ) i ON true
    LEFT JOIN LATERAL (SELECT sum(amount) AS amount FROM purchase_payments WHERE business_id=p.business_id AND purchase_id=p.id) pay ON true
    LEFT JOIN LATERAL (SELECT sum(total_amount) AS amount FROM purchase_returns WHERE business_id=p.business_id AND purchase_id=p.id AND status='completed') ret ON true
    LEFT JOIN LATERAL (
      SELECT sum(round(pi.total * pi.cancelled_quantity / nullif(pi.quantity,0),2)) AS cancelled,
        bool_or(pi.quantity > pi.received_quantity+pi.cancelled_quantity) AS pending
      FROM purchase_items pi WHERE pi.business_id=p.business_id AND pi.purchase_id=p.id
    ) items ON true
    WHERE p.business_id=${business} AND ${byLocation(sql`p.location_id`, ids)}
      AND (p.due_amount>0 OR ${dateInWindow(sql`i.first_date`, window)})
  `);
  const received = await getPurchaseReceivedAmountsInTx(tx, business, rows.map((r) => r.id));
  const events: AmountRow[] = [];
  for (const row of rows) {
    const order = Math.max(0, Number(row.total) - Number(row.cancelled));
    const goods = Math.min(order, Math.max(0, received.get(row.id) ?? 0));
    const credits = Math.min(goods, Number(row.returned));
    const payable = goods - credits;
    const paid = Math.max(0, Number(row.paid));
    const remaining = Math.max(0, payable - paid);
    const date = Number(row.approvedInvoiced) >= payable ? row.dueDate : null;
    const common = { sourceId: row.id, locationId: row.locationId, paymentAccountId: null, currency: row.currency,
      direction: "out" as const, source: "purchase" as const, reference: row.reference, sourceDate: row.sourceDate };
    if (goods > 0 && (toMoneyString(remaining) !== "0.00" || (date && date >= window.from && date <= window.to))) {
      events.push({ ...common, id: `payable:${row.id}`, kind: "payable", title: "Received supplier payable",
        dueDate: date, total: toMoneyString(goods), applied: toMoneyString(credits + Math.min(payable, paid)),
        remaining: toMoneyString(remaining), status: toMoneyString(remaining) === "0.00" ? "settled" : paid + credits > 0 ? "partial" : "open",
        confidence: "confirmed", scheduleNeedsReview: !date && row.invoiceCount > 0,
        note: date && row.invoiceReference ? `Reviewed invoice ${row.invoiceReference}` :
          row.invoiceCount ? "Invoice dates or coverage need review before this payable can be dated." : "No reviewed supplier invoice with a due date." });
    }
    const commitment = Math.max(0, order - goods - Math.max(0, paid - payable));
    if (row.canHaveCommitment && toMoneyString(commitment) !== "0.00") {
      events.push({ ...common, id: `commitment:${row.id}`, kind: "commitment", title: "Unreceived purchase commitment",
        dueDate: row.deliveryDate, total: toMoneyString(commitment), applied: "0.00", remaining: toMoneyString(commitment),
        status: "planned", confidence: "estimated", note: "The date represents expected delivery." });
    }
  }
  return events;
}

function readRecurringExpenses(tx: Tx, business: number, ids: number[] | null, currency: string, window: Window) {
  return tx.execute<AmountRow>(sql`
    SELECT 'recurring:' || e.expense_template_id || ':' || e.recurrence_date::text AS id,
      'recurring_expense' AS kind,e.id AS "sourceId",'Expense #' || e.id AS reference,e.title,
      e.recurrence_date::text AS "dueDate",e.location_id AS "locationId",p.account AS "paymentAccountId",
      ${currency} AS currency, e.amount::text AS total,least(e.amount,coalesce(p.paid,0))::text AS applied,
      (CASE WHEN e.deleted_at IS NOT NULL THEN 0 ELSE greatest(0,e.amount-coalesce(p.paid,0)) END)::text AS remaining,
      'out' AS direction,'confirmed' AS confidence,'expense' AS source,
      CASE WHEN e.deleted_at IS NOT NULL THEN 'cancelled' WHEN coalesce(p.paid,0)>=e.amount THEN 'settled'
        WHEN coalesce(p.paid,0)>0 THEN 'partial' ELSE 'open' END AS status
    FROM expenses e
    LEFT JOIN LATERAL (
      SELECT sum(amount) AS paid, CASE WHEN count(distinct payment_account_id)=1 AND count(*)=count(payment_account_id)
        THEN min(payment_account_id) END AS account
      FROM expense_payments WHERE business_id=e.business_id AND expense_id=e.id
    ) p ON true
    WHERE e.business_id=${business} AND e.expense_template_id IS NOT NULL
      AND ${byLocation(sql`e.location_id`, ids)} AND e.recurrence_date<=${window.to}::date
      AND (${dateInWindow(sql`e.recurrence_date`, window)} OR (e.deleted_at IS NULL AND e.amount>coalesce(p.paid,0)))
  `).then((r) => r.rows);
}

async function projectRecurringExpenses(tx: Tx, business: number, ids: number[] | null, currency: string, window: Window) {
  const { rows } = await tx.execute<{
    id: number; title: string; amount: string; locationId: number | null; frequency: string; anchor: number; next: string; end: string | null;
  }>(sql`
    SELECT id,title,amount::text,location_id AS "locationId",frequency,
      extract(day from start_date)::int AS anchor,next_generation_date::text AS next,end_date::text AS "end"
    FROM expense_templates WHERE business_id=${business} AND is_active AND ${byLocation(sql`location_id`, ids)}
      AND next_generation_date<=${window.to}::date AND (end_date IS NULL OR next_generation_date<=end_date)
  `);
  const events: AmountRow[] = [];
  for (const template of rows) {
    const firstInWindow = occurrenceAtOrAfter(template.next, window.from, template.frequency, template.anchor);
    // Show one overdue ungenerated occurrence, then jump to the selected window.
    for (let date = template.next < window.from ? template.next : firstInWindow;
      date <= window.to && (!template.end || date <= template.end);
      date = date < window.from ? firstInWindow : advancePeriod(date, template.frequency, template.anchor)) {
      events.push({
        id: `recurring:${template.id}:${date}`, kind: "recurring_expense", source: "template", sourceId: template.id,
        title: template.title, reference: `Template #${template.id}`, dueDate: date, locationId: template.locationId,
        currency, paymentAccountId: null, total: template.amount, applied: "0.00", remaining: template.amount,
        direction: "out", status: "planned", confidence: "estimated",
      });
    }
  }
  return events;
}

function readPayroll(tx: Tx, business: number, currency: string, window: Window) {
  return tx.execute<AmountRow>(sql`
    WITH batches AS (
      SELECT per.id, per.period_start, per.payment_due_date, per.status,
        sum(r.net_amount) AS total, sum(least(r.net_amount,coalesce(pay.paid,0))) AS applied
      FROM payroll_periods per
      JOIN payroll_records r ON r.business_id=per.business_id AND r.period_id=per.id
      LEFT JOIN LATERAL (SELECT sum(amount) AS paid FROM payroll_payments WHERE business_id=r.business_id AND payroll_record_id=r.id) pay ON true
      WHERE per.business_id=${business} AND per.status IN ('approved','partial','paid','cancelled')
        AND (per.payment_due_date IS NULL OR per.payment_due_date<=${window.to}::date)
      GROUP BY per.id
    )
    SELECT 'payroll:'||id AS id,'payroll' AS kind,id AS "sourceId",to_char(period_start,'YYYY-MM') AS reference,
      'Approved payroll' AS title,payment_due_date::text AS "dueDate",null::int AS "locationId",null::int AS "paymentAccountId",
      ${currency} AS currency,total::text,applied::text,
      (CASE WHEN status='cancelled' THEN 0 ELSE greatest(0,total-applied) END)::text AS remaining,
      'out' AS direction,'confirmed' AS confidence,'payroll' AS source,
      CASE WHEN status='cancelled' THEN 'cancelled' WHEN total<=applied THEN 'settled' WHEN applied>0 THEN 'partial' ELSE 'open' END AS status
    FROM batches WHERE (total>applied AND status<>'cancelled') OR ${dateInWindow(sql`payment_due_date`, window)}
  `).then((r) => r.rows);
}

function readSettlements(tx: Tx, business: number, window: Window) {
  return tx.execute<AmountRow>(sql`
    WITH batch_totals AS (
      SELECT p.id,p.reference,p.provider,p.expected_deposit_date AS expected,coalesce(bank.amount,0) AS observed,
        sum(CASE l.kind
          WHEN 'payment' THEN l.gross_poisha WHEN 'refund' THEN -l.gross_poisha
          WHEN 'adjustment_debit' THEN -l.gross_poisha WHEN 'adjustment_credit' THEN l.gross_poisha
          WHEN 'chargeback' THEN -l.gross_poisha WHEN 'chargeback_reversal' THEN l.gross_poisha
          WHEN 'balance_offset' THEN -l.gross_poisha ELSE 0 END - l.fee_poisha) AS net
      FROM sslcommerz_payouts p JOIN sslcommerz_settlement_lines l ON l.business_id=p.business_id AND l.payout_id=p.id
      LEFT JOIN LATERAL (SELECT sum(amount_poisha) AS amount FROM sslcommerz_payout_deposits
        WHERE business_id=p.business_id AND payout_id=p.id) bank ON true
      WHERE p.business_id=${business} AND p.completed_at IS NULL AND p.non_bank_disposition IS NULL
        AND p.settlement_import_id IS NOT NULL
      GROUP BY p.id,bank.amount
    )
    SELECT 'settlement:deposit:'||d.id AS id,'settlement' AS kind,p.id AS "sourceId",
      p.reference || ' · ' || d.reference AS reference,'Provider bank movement' AS title,d.deposit_date::text AS "dueDate",
      null::int AS "locationId",d.bank_account_id AS "paymentAccountId",'BDT' AS currency,
      round(abs(d.amount_poisha)/100::numeric,2)::text AS total,
      (CASE WHEN j.status='posted' THEN round(abs(d.amount_poisha)/100::numeric,2) ELSE 0 END)::text AS applied,
      (CASE WHEN j.status IN ('posted','reversed') THEN 0 ELSE round(abs(d.amount_poisha)/100::numeric,2) END)::text AS remaining,
      CASE WHEN d.amount_poisha>0 THEN 'in' ELSE 'out' END AS direction,
      CASE WHEN j.status='posted' THEN 'settled' WHEN j.status='reversed' THEN 'reversed' WHEN p.approved_at IS NULL THEN 'review' ELSE 'open' END AS status,
      CASE WHEN j.status IS NULL AND p.approved_at IS NULL THEN 'review' ELSE 'confirmed' END AS confidence,p.provider AS source
    FROM sslcommerz_payouts p JOIN sslcommerz_payout_deposits d ON d.business_id=p.business_id AND d.payout_id=p.id
    LEFT JOIN journal_entries j ON j.business_id=d.business_id AND j.id=d.journal_id
    WHERE p.business_id=${business} AND d.deposit_date<=${window.to}::date
      AND (j.id IS NULL OR ${dateInWindow(sql`d.deposit_date`, window)})
    UNION ALL
    SELECT 'settlement:batch:'||id,'settlement',id,reference,'Provider settlement awaiting bank evidence',expected::text,null,null,
      'BDT',round(abs(net-observed)/100::numeric,2)::text,'0.00',round(abs(net-observed)/100::numeric,2)::text,
      CASE WHEN net>0 THEN 'in' ELSE 'out' END,'review','review',provider
    FROM batch_totals WHERE (net>0 AND observed>=0 AND observed<net) OR (net<0 AND observed<=0 AND observed>net)
  `).then((r) => r.rows);
}

function endOfMonth(date: string) {
  const nextMonth = new Date(`${date.slice(0, 7)}-01T00:00:00Z`);
  nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1, 0);
  return nextMonth.toISOString().slice(0, 10);
}

async function readFinancingEvents(tx: Tx, businessId: number, currency: string, today: string, through: string): Promise<AmountRow[]> {
  const loans = await readFinancingPortfolio(tx, businessId, through, today);
  return loans.flatMap((loan): AmountRow[] => {
    if (loan.revision === 0 && loan.principalOutstanding !== null && decimalToMinor(loan.principalOutstanding) > 0n) {
      return [{ id: `financing-unscheduled:${loan.id}`, kind: "financing", source: "loan", sourceId: loan.id,
        title: "Loan repayment dates needed", reference: loan.lenderName, dueDate: null, locationId: null, paymentAccountId: null,
        currency, direction: "out", total: loan.principalOutstanding, applied: "0.00", remaining: loan.principalOutstanding, status: "review",
        confidence: "review", note: loan.dueDate ? `Recorded maturity ${loan.dueDate}. Installment and interest dates need confirmation.` : "Installment and interest dates need confirmation." }];
    }
    return loan.installments.map((row) => ({
    id: `financing:${loan.id}:${row.date}`, kind: "financing", source: "loan", sourceId: loan.id,
    title: "Loan installment", reference: loan.lenderName, dueDate: row.date, locationId: null, paymentAccountId: null,
    currency, direction: "out", total: row.total, applied: formatMinor(decimalToMinor(row.total) - decimalToMinor(row.remaining)),
    remaining: row.remaining, status: row.status === "settled" ? "settled" : decimalToMinor(row.remaining) < decimalToMinor(row.total) ? "partial" : "open",
    confidence: "confirmed", note: `Remaining principal ${row.principalDue} · interest ${row.interestDue}`,
    }));
  });
}

export function getFinancialCalendar(access: CalendarAccess, query: CalendarQuery, executor?: Tx) {
  const read = async (tx: Tx) => {
    const { businessId, allowedLocations } = access;
    const today = await todayForBusiness(tx, businessId);
    const from = query.from ?? `${today.slice(0,7)}-01`;
    const to = query.to ?? endOfMonth(today);
    if (from > to || Date.parse(to) - Date.parse(from) > 365 * 86_400_000) {
      throw new BadRequestError("Choose a valid range of up to 366 days.");
    }
    const locationRows = await tx.select({ id: locations.id, name: locations.name }).from(locations)
      .where(and(eq(locations.businessId, businessId), allowedLocations === null ? undefined :
        allowedLocations.length ? inArray(locations.id, allowedLocations) : sql`false`)).orderBy(locations.name);
    if (query.locationId !== undefined && !locationRows.some((row) => row.id === query.locationId)) {
      throw new NotFoundError("Location not found.");
    }
    const scope = query.locationId === undefined ? allowedLocations : [query.locationId];
    const accountRows = await tx.select({ id: paymentAccounts.id, name: paymentAccounts.name }).from(paymentAccounts)
      .where(eq(paymentAccounts.businessId, businessId)).orderBy(paymentAccounts.name);
    if (query.paymentAccountId !== undefined && !accountRows.some((row) => row.id === query.paymentAccountId)) {
      throw new NotFoundError("Payment account not found.");
    }
    const [owner] = await tx.select({ currency: businesses.currency, timezone: businesses.timezone }).from(businesses).where(eq(businesses.id, businessId));
    if (!owner) throw new NotFoundError("Business not found.");
    const window = { today, from, to };
    const wants = (kind: Kind) => query.kind === undefined || query.kind === kind;
    // Payroll approval accrues one business-wide payable. Employee locations
    // can change after approval and cannot establish historic branch balances.
    const showPayroll = scope === null;
    const showSettlements = scope === null && access.canReconcile;
    const receivables = await (wants("receivable") ? readReceivables(tx, businessId, scope, owner.currency, owner.timezone, window) : []);
    const payables = await (wants("payable") || wants("commitment") ? readPayables(tx, businessId, scope, owner.currency, owner.timezone, window) : []);
    const recurring = await (wants("recurring_expense") ? readRecurringExpenses(tx, businessId, scope, owner.currency, window) : []);
    const planned = await (wants("recurring_expense") ? projectRecurringExpenses(tx, businessId, scope, owner.currency, window) : []);
    const payroll = await (wants("payroll") && showPayroll ? readPayroll(tx, businessId, owner.currency, window) : []);
    const settlements = await (wants("settlement") && showSettlements ? readSettlements(tx, businessId, window) : []);
    const financing = await (wants("financing") && scope === null ? readFinancingEvents(tx, businessId, owner.currency, today, access.includeBookedFinancing ? to : today) : []);
    const byId = new Map(planned.map((row) => [row.id, row]));
    for (const row of [...receivables, ...payables, ...recurring, ...payroll, ...settlements, ...financing]) byId.set(row.id, row);
    const recordedAccountIds = new Set([...byId.values()].map((row) => row.paymentAccountId));
    const scopedRows = [...byId.values()].filter((row) => wants(row.kind) &&
      (query.paymentAccountId === undefined || query.paymentAccountId === row.paymentAccountId));
    const rows = scopedRows.map((row) => ({
      ...row, overdue: row.dueDate !== null && row.dueDate < today && Number(row.remaining) > 0 && row.kind !== "commitment",
    })).sort((a,b) => (a.dueDate ?? "").localeCompare(b.dueDate ?? "") || a.id.localeCompare(b.id));
    const dated = rows.filter((row) => row.dueDate !== null && row.dueDate >= from && row.dueDate <= to);
    const undated = rows.filter((row) => row.dueDate === null && Number(row.remaining)>0);
    const earlier = rows.filter((row) => row.dueDate !== null && row.dueDate < from && Number(row.remaining)>0);
    return {
      today, range: { from,to }, locations: locationRows,
      accounts: allowedLocations === null ? accountRows : accountRows.filter((row) => recordedAccountIds.has(row.id)),
      showSettlements, showPayroll,
      dated: executor ? dated : dated.slice(0,DISPLAY_LIMIT),
      undated: executor ? undated : undated.slice(0,DISPLAY_LIMIT),
      earlier: executor ? earlier : earlier.slice(0,DISPLAY_LIMIT),
      counts: { dated: dated.length, undated: undated.length, earlier: earlier.length },
    };
  };
  return executor ? read(executor) : db.transaction(read, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export function setCalendarDueDate(
  access: CalendarAccess, actorUserId: number, kind: "receivable" | "payroll" | "settlement", id: number,
  input: { dueDate: string | null; evidence: string },
) {
  return db.transaction(async (tx) => {
    const { businessId, allowedLocations } = access;
    let before: string | null;
    let locationId: number | null = null;
    let entityType: "sale" | "payroll_period" | "provider_payout";
    if (kind === "receivable") {
      const [sale] = await tx.select().from(sales).where(and(eq(sales.businessId,businessId),eq(sales.id,id),
        eq(sales.channel,"pos"),eq(sales.status,"completed"),byLocation(sql`${sales.locationId}`, allowedLocations))).for("update");
      if (!sale || !sale.customerId || Number(sale.dueAmount)<=0) throw new NotFoundError("Open customer receivable not found.");
      if (input.dueDate && input.dueDate < businessLocalDate(sale.saleDate, await getBusinessTimezone(tx,businessId))) {
        throw new BadRequestError("Due date precedes the invoice.");
      }
      entityType = "sale";
      before = sale.collectionDueDate;
      locationId = sale.locationId;
      await tx.update(sales).set({ collectionDueDate: input.dueDate, collectionDueEvidence: input.dueDate ? input.evidence : null })
        .where(and(eq(sales.businessId,businessId),eq(sales.id,id)));
    } else if (kind === "payroll") {
      if (allowedLocations !== null) throw new ForbiddenError("Business-wide access is required to schedule the shared payroll period.");
      const [period] = await tx.select().from(payrollPeriods).where(and(eq(payrollPeriods.businessId,businessId),eq(payrollPeriods.id,id))).for("update");
      if (!period || period.status === "cancelled" || period.status === "paid") throw new NotFoundError("Open payroll period not found.");
      if (input.dueDate && input.dueDate < period.periodStart) throw new BadRequestError("Due date precedes the payroll period.");
      before = period.paymentDueDate;
      entityType = "payroll_period";
      await tx.update(payrollPeriods).set({ paymentDueDate: input.dueDate, paymentDueEvidence: input.dueDate ? input.evidence : null, updatedAt: new Date() })
        .where(and(eq(payrollPeriods.businessId,businessId),eq(payrollPeriods.id,id)));
    } else {
      if (allowedLocations !== null || !access.canReconcile) throw new ForbiddenError("Business-wide settlement reconciliation access is required.");
      await lockPayoutReconciliation(tx,businessId);
      const [payout] = await tx.select().from(sslcommerzPayouts)
        .where(and(eq(sslcommerzPayouts.id,id),eq(sslcommerzPayouts.businessId,businessId))).for("update");
      if (!payout || !payout.settlementImportId || payout.completedAt || payout.nonBankDisposition) {
        throw new NotFoundError("Provider settlement awaiting bank evidence not found.");
      }
      before = payout.expectedDepositDate;
      entityType = "provider_payout";
      await tx.update(sslcommerzPayouts).set({
        expectedDepositDate: input.dueDate, expectedDepositEvidence: input.dueDate ? input.evidence : null, updatedAt: new Date(),
      }).where(and(eq(sslcommerzPayouts.id,id),eq(sslcommerzPayouts.businessId,businessId)));
    }
    await recordAuditInTx(tx, { businessId, actorUserId, locationId, action: "finance.calendar.due_date_updated",
      entityType, entityId: id,
      beforeState: { dueDate: before }, afterState: { dueDate: input.dueDate } });
    return { dueDate: input.dueDate };
  });
}

export function linkRecurringExpense(
  access: CalendarAccess, actorUserId: number, templateId: number, expenseId: number, occurrence: string,
) {
  return db.transaction(async (tx) => {
    const { businessId, allowedLocations } = access;
    const [template] = await tx.select().from(expenseTemplates).where(and(
      eq(expenseTemplates.businessId,businessId),eq(expenseTemplates.id,templateId),
      byLocation(sql`${expenseTemplates.locationId}`, allowedLocations),
    )).for("update");
    if (!template) throw new NotFoundError("Recurring template not found.");
    const [expense] = await tx.select().from(expenses).where(and(
      eq(expenses.businessId,businessId),eq(expenses.id,expenseId),
      byLocation(sql`${expenses.locationId}`, allowedLocations),
    )).for("update");
    if (!expense || expense.deletedAt || expense.locationId !== template.locationId) {
      throw new NotFoundError("Active expense for this template’s location not found.");
    }
    if (expense.expenseTemplateId === templateId && expense.recurrenceDate === occurrence) return { expenseId };
    if (!template.isActive || occurrence < template.nextGenerationDate || (template.endDate && occurrence > template.endDate) ||
      occurrenceAtOrAfter(template.nextGenerationDate, occurrence, template.frequency, Number(template.startDate.slice(8,10))) !== occurrence) {
      throw new BadRequestError("Choose an upcoming occurrence of an active template.");
    }
    if (expense.expenseTemplateId !== null) throw new ConflictError("This expense already belongs to a recurring occurrence.");
    const [existing] = await tx.select({ id: expenses.id }).from(expenses).where(and(eq(expenses.businessId,businessId),
      eq(expenses.expenseTemplateId,templateId),eq(expenses.recurrenceDate,occurrence)));
    if (existing) throw new ConflictError("This occurrence already has an expense.");
    await tx.update(expenses).set({ expenseTemplateId: templateId, recurrenceDate: occurrence, updatedBy: actorUserId })
      .where(and(eq(expenses.id,expenseId),eq(expenses.businessId,businessId)));
    await recordAuditInTx(tx, { businessId, actorUserId, locationId: expense.locationId, action: "finance.calendar.expense_linked",
      entityType: "expense", entityId: expenseId, metadata: { templateId, occurrence } });
    return { expenseId };
  });
}
