import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { cashForecastSnapshots as snapshots } from "../../db/schema/cashForecastSnapshots.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { getBusinessTimezone } from "../../services/ledger.js";
import { ConflictError, NotFoundError } from "../../utils/handleError.js";
import { businessLocalDate, decimalToMinor, formatMinor } from "../../utils/money.js";
import { actualMovements, getActualCashFlow, getCashPosition } from "./finance.actualCash.service.js";
import { getFinancialCalendar } from "./finance.calendar.service.js";
import { lockFinancialRequest } from "./financialLossPolicy.js";
import {
  backtestCashSales, daysBetween, fitCashSales, forecastEnd, forecastModelVersion, measureErrors, projectCash,
  salesWindow, shiftDay, timingFromSamples,
  type CashForecast, type CashSaleObservation, type ExcludedObligations, type ExclusionReason,
  type ForecastCashEvent, type ForecastHorizon,
} from "./finance.forecast.calculations.js";

async function forecastClock(tx: Tx, businessId: number) {
  const { rows } = await tx.execute<{ seconds: string }>(sql`select extract(epoch from transaction_timestamp())::text as seconds`);
  const cutoff = new Date(Number(rows[0]!.seconds)*1000);
  const timezone = await getBusinessTimezone(tx,businessId);
  return { cutoff, timezone, origin: businessLocalDate(cutoff,timezone) };
}

function salesObservations(tx: Tx, businessId: number, cutoff: Date, timezone: string, from: string, to: string) {
  return tx.execute<CashSaleObservation>(sql`
    SELECT j.entry_date::text AS date, (j.posted_at AT TIME ZONE ${timezone})::date::text AS "knownOn",
      sum(l.debit)::text AS amount
    FROM journal_entries j
    JOIN sales s ON s.business_id=j.business_id AND s.id=j.source_id AND s.channel='pos'
    JOIN journal_entry_lines l ON l.business_id=j.business_id AND l.entry_id=j.id
    JOIN chart_of_accounts a ON a.business_id=j.business_id AND a.id=l.account_id AND a.is_cash
    WHERE j.business_id=${businessId} AND j.source_type='sale' AND j.status IN ('posted','reversed')
      AND j.posted_at<=${cutoff} AND j.entry_date BETWEEN ${from}::date AND ${to}::date
      AND l.description='Sale payment (cash)' AND l.debit>0
    GROUP BY 1, 2
  `).then((result) => result.rows);
}

function paymentTiming(tx: Tx, businessId: number, cutoff: Date, timezone: string, from: string, to: string) {
  return tx.execute<{ category: "receivable" | "payable"; delay: number }>(sql`
    WITH evidence AS (
      SELECT 'receivable' AS category, s.id,
        min(j.entry_date) - ((s.purchase_date AT TIME ZONE 'UTC') AT TIME ZONE ${timezone})::date AS delay
      FROM journal_entries j JOIN sale_payments p ON p.business_id=j.business_id AND p.id=j.source_id
      JOIN sales s ON s.business_id=p.business_id AND s.id=p.sale_id
      WHERE j.business_id=${businessId} AND j.source_type='sale_due_collection' AND j.status='posted'
        AND j.posted_at<=${cutoff} AND j.entry_date BETWEEN ${from}::date AND ${to}::date
        AND s.channel='pos' AND p.amount>0
        AND EXISTS (SELECT 1 FROM journal_entry_lines l JOIN chart_of_accounts a
          ON a.business_id=l.business_id AND a.id=l.account_id AND a.is_cash
          WHERE l.business_id=j.business_id AND l.entry_id=j.id AND l.debit>0)
      GROUP BY s.id
      UNION ALL
      SELECT 'payable', o.id, min(j.entry_date) - ((o.purchase_date AT TIME ZONE 'UTC') AT TIME ZONE ${timezone})::date
      FROM journal_entries j JOIN purchase_payments p ON p.business_id=j.business_id AND p.id=j.source_id
      JOIN purchases o ON o.business_id=p.business_id AND o.id=p.purchase_id
      WHERE j.business_id=${businessId} AND j.source_type='purchase_payment' AND j.status='posted'
        AND j.posted_at<=${cutoff} AND j.entry_date BETWEEN ${from}::date AND ${to}::date
        AND p.amount>0 AND NOT p.is_advance_allocation
      GROUP BY o.id
    )
    SELECT category, delay FROM evidence
  `).then((result) => result.rows);
}

const assumptions = [
  "Opening cash is the recorded ledger balance at the cutoff. The forecast starts on the next business calendar date.",
  "New sales use the average of posted POS cash sales for the same weekday over up to 56 complete days, including days with no receipts. Other new sales tenders are outside this estimate.",
  "Dated obligations use the calendar’s reconciled remaining amounts. Future recurring expenses use their configured amount.",
  "Future-dated cash journals already posted are shown as recorded movements. Recorded POS cash sales on a forecast date reduce its new-sales estimate.",
  "Undated customer and supplier balances use the median observed delay from invoice or purchase order to a posted payment over up to 180 complete ledger days, with at least five examples. The estimate places the remaining amount on that date.",
  "Explicit loan installments use scheduled principal and interest less payments already posted through the horizon. Outstanding overdue installments are placed on the first forecast day.",
  "Other past-due items, purchase commitments, unverifiable settlement amounts, and unsupported currencies stay outside projected totals.",
];

export async function generateCashForecast(businessId: number, horizon: ForecastHorizon): Promise<CashForecast> {
  return (await generateCashForecastWithPosition(businessId, horizon)).forecast;
}

export function generateCashForecastWithPosition(businessId: number, horizon: ForecastHorizon) {
  return db.transaction(async (tx) => {
    const { cutoff, origin, timezone } = await forecastClock(tx,businessId);
    const from = shiftDay(origin,1);
    const to = forecastEnd(origin,horizon);
    const lastComplete = shiftDay(origin,-1);
    const position = await getCashPosition(businessId,tx);
    const calendar = await getFinancialCalendar({ businessId, allowedLocations: null, canReconcile: true, includeBookedFinancing: true },{ from,to },tx);
    const mixedCurrency = position.accounts.some((row) => row.flags.currencyMismatch);
    const opening = position.asOf === origin && !mixedCurrency ? position.recordedCash : null;
    const ledgerStart = position.openingDate ?? origin;
    const history = await salesObservations(tx,businessId,cutoff,timezone,shiftDay(origin,-salesWindow),lastComplete);
    const receiptModel = fitCashSales(history,ledgerStart,lastComplete,origin);
    const samples = await paymentTiming(tx,businessId,cutoff,timezone,[ledgerStart,shiftDay(origin,-180)].sort().at(-1)!,lastComplete);
    const collections = timingFromSamples(samples.filter((row) => row.category === "receivable").map((row) => row.delay));
    const supplierPayments = timingFromSamples(samples.filter((row) => row.category === "payable").map((row) => row.delay));

    const calendarRows = [...calendar.dated, ...calendar.earlier, ...calendar.undated];
    const events: ForecastCashEvent[] = [];
    const excluded = new Map<string,Omit<ExcludedObligations,"amount"> & { minor: bigint }>();
    for (const row of calendarRows) {
      const amount = decimalToMinor(row.remaining);
      if (amount <= 0n) continue;
      let date = row.dueDate;
      let confidence: ForecastCashEvent["confidence"] = row.confidence === "confirmed" ? "confirmed" : "estimated";
      let basis = row.confidence === "confirmed" ? "Calendar date and remaining balance" : "Configured recurrence";
      let reason: ExclusionReason | undefined;
      if (row.kind === "financing" && date && date < from) {
        date = from;
        basis = "Outstanding installment due by the forecast start";
      }
      if (row.currency !== position.currency) reason = "other_currency";
      else if (row.kind === "commitment") reason = "purchase_commitment";
      else if (row.confidence === "review" || row.scheduleNeedsReview) reason = "awaiting_verification";
      else if (!date && row.sourceDate && (row.kind === "receivable" || row.kind === "payable")) {
        const timing = row.kind === "receivable" ? collections : supplierPayments;
        if (timing.medianDays !== null) {
          date = shiftDay(row.sourceDate,timing.medianDays);
          confidence = "estimated";
          basis = `Median recorded payment delay · ${timing.medianDays} days across ${timing.samples} source records`;
        }
      }
      reason ??= !date ? "undated" : date < from ? "past_due" : date > to ? "outside_horizon" : undefined;
      if (reason) {
        const key = `${reason}:${row.currency}:${row.direction}`;
        const group = excluded.get(key) ?? { reason, currency: row.currency, direction: row.direction, count: 0, minor: 0n };
        group.count++;
        group.minor += amount;
        excluded.set(key,group);
      } else if (date) {
        events.push({ id: row.id, date, category: row.kind, direction: row.direction,
          amount: formatMinor(amount), confidence, reference: row.reference,basis });
      }
    }
    const commission = await tx.execute<{ date: string | null; amount: string; count: number }>(sql`
      SELECT e.due_on::text AS date, sum(balance.amount)::text AS amount, count(*)::int AS count
      FROM commission_entries e CROSS JOIN LATERAL (
        SELECT e.recognized_amount
          - coalesce((SELECT sum(a.liability_reduction) FROM commission_entries a
            WHERE a.business_id=e.business_id AND a.original_entry_id=e.id),0)
          - coalesce((SELECT sum(p.amount-p.recovered_amount) FROM commission_settlements p
            WHERE p.business_id=e.business_id AND p.entry_id=e.id AND p.reversed_at IS NULL),0)
          - coalesce((SELECT sum(p.reversal_expense_credit) FROM commission_settlements p
            WHERE p.business_id=e.business_id AND p.entry_id=e.id),0)
          - coalesce((SELECT sum(a.amount) FROM commission_payroll_allocations a
            WHERE a.business_id=e.business_id AND a.entry_id=e.id AND a.approved_at IS NOT NULL AND a.released_at IS NULL),0) AS amount
      ) balance
      WHERE e.business_id=${businessId} AND e.recognized_amount IS NOT NULL AND balance.amount > 0
      GROUP BY e.due_on
    `);
    for (const row of commission.rows) {
      if (row.date && row.date <= to) {
        events.push({ id: `commission:${row.date}`, date: row.date < from ? from : row.date,
          category: "commission", direction: "out", amount: row.amount, confidence: "confirmed",
          reference: "Approved commission payable", basis: "Approved unpaid commission and expected payment date",
        });
      } else {
        const reason = row.date ? "outside_horizon" : "undated";
        const key = `${reason}:${position.currency}:out`;
        const group = excluded.get(key) ?? { reason, currency: position.currency, direction: "out", count: 0, minor: 0n };
        group.count += row.count;
        group.minor += decimalToMinor(row.amount);
        excluded.set(key, group);
      }
    }

    const posted = opening === null ? [] : await actualMovements(tx,businessId,from,to);
    const postedSales = opening === null || !receiptModel.model ? [] : await salesObservations(tx,businessId,cutoff,timezone,from,to);
    const salesByDate = new Map<string,bigint>();
    for (const sale of postedSales) salesByDate.set(sale.date,(salesByDate.get(sale.date) ?? 0n)+decimalToMinor(sale.amount));
    for (const row of posted) {
      for (const direction of ["in","out"] as const) {
        const value = decimalToMinor(direction === "in" ? row.inflow : row.outflow);
        if (value > 0n) events.push({
          id: `posted:${row.day}:${row.source}:${row.category}:${direction}`,
          date: row.day, category: row.source, direction, amount: formatMinor(value), confidence: "recorded",
          reference: row.source.replaceAll("_"," "), basis: "Posted journal with a future accounting date",
        });
      }
    }
    if (receiptModel.model) {
      for (let date = from; date <= to; date = shiftDay(date,1)) {
        const amount = receiptModel.model.byWeekday[new Date(date).getUTCDay()]! - (salesByDate.get(date) ?? 0n);
        if (amount > 0n) events.push({ id: `cash-sales:${date}`, date, category: "cash_sales", direction: "in",
          amount: formatMinor(amount), confidence: "estimated", reference: "New POS cash sales", basis: "Average recorded receipts for this weekday" });
      }
    }
    events.sort((a,b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));

    const reasons = [];
    if (opening === null) reasons.push("A consolidated recorded opening balance is unavailable.");
    if (mixedCurrency) reasons.push("Cash accounts use different currencies. Forecast totals require one ledger currency.");
    if (!receiptModel.model) reasons.push("New-sales estimate requires 28 complete ledger days and receipts on at least four days.");
    if ([...excluded.values()].some((entry) => entry.reason !== "outside_horizon")) reasons.push("Some obligations are outside projected totals.");
    if (position.accounts.some((row) => row.recordedBalance !== null && decimalToMinor(row.recordedBalance)!==0n && row.checkStatus!=="matched")) {
      reasons.push("Some recorded accounts lack a matching reconciliation check.");
    }
    if (daysBetween(origin,to)>salesWindow) reasons.push("The horizon extends beyond the recent sales training window.");
    const forecast: CashForecast = {
      modelVersion: forecastModelVersion, cutoffAt: cutoff.toISOString(), origin, timezone, currency: position.currency, horizon,
      from,to,opening,events,excluded: [...excluded.values()].map(({ minor,...row }) => ({ ...row, amount: formatMinor(minor) })),
      assumptions, ...opening === null ? { daily: [], monthly: [] } : projectCash(opening,from,to,events),
      confidence: {
        level: opening === null ? "unavailable" : reasons.length > 0 ? "limited" : "supported",
        reasons, historyDays: receiptModel.historyDays, activeSalesDays: receiptModel.activeDays, collections,supplierPayments,
      },
    };
    return { forecast, position, calendarRows };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export async function saveCashForecast(businessId: number, actorId: number, requestId: string, horizon: ForecastHorizon) {
  const lookup = and(eq(snapshots.businessId,businessId),eq(snapshots.requestId,requestId));
  const [existing] = await db.select().from(snapshots).where(lookup);
  if (existing) {
    if (existing.horizon !== horizon) throw new ConflictError("This request ID already saved a different horizon.");
    return existing;
  }
  const forecast = await generateCashForecast(businessId,horizon);
  if (forecast.opening === null) throw new ConflictError("Record an opening cash balance before saving a forecast.");
  return db.transaction(async (tx) => {
    await lockFinancialRequest(tx,businessId,"cash-forecast-snapshot",requestId);
    const [prior] = await tx.select().from(snapshots).where(lookup);
    if (prior) {
      if (prior.horizon !== horizon) throw new ConflictError("This request ID already saved a different horizon.");
      return prior;
    }
    const [saved] = await tx.insert(snapshots).values({
      businessId, requestId, createdBy: actorId, cutoffAt: new Date(forecast.cutoffAt),
      originDate: forecast.origin, horizon, modelVersion: forecast.modelVersion, forecast,
    }).returning();
    if (!saved) throw new Error("Failed to save the cash forecast snapshot.");
    await recordAuditInTx(tx,{ businessId, actorUserId: actorId, action: "finance.forecast.saved",
      entityType: "cash_forecast_snapshot", entityId: saved.id, metadata: { horizon, originDate: forecast.origin } });
    return saved;
  });
}

export function listCashForecasts(businessId: number, beforeId?: number) {
  return db.select({ id: snapshots.id, cutoffAt: snapshots.cutoffAt, originDate: snapshots.originDate,
    horizon: snapshots.horizon, modelVersion: snapshots.modelVersion }).from(snapshots)
    .where(and(eq(snapshots.businessId,businessId),beforeId === undefined ? undefined : sql`${snapshots.id}<${beforeId}`))
    .orderBy(desc(snapshots.id)).limit(30);
}

export async function getCashForecastSnapshot(businessId: number, id: number) {
  const [row] = await db.select().from(snapshots).where(and(eq(snapshots.businessId,businessId),eq(snapshots.id,id)));
  if (!row) throw new NotFoundError("Forecast snapshot not found.");
  return row;
}

export async function compareCashForecast(businessId: number, id: number) {
  const { forecast } = await getCashForecastSnapshot(businessId,id);
  const { origin } = await db.transaction((tx) => forecastClock(tx,businessId),{ accessMode: "read only" });
  const to = [shiftDay(origin,-1),forecast.to].sort()[0]!;
  const empty = { rows: [], metrics: null };
  if (to < forecast.from) return { ...empty, status: "pending" as const };
  const actual = await getActualCashFlow(businessId,forecast.from,to);
  const report = actual.report;
  if (!report || report.range.from !== forecast.from || actual.currency !== forecast.currency ||
    report.reconciliation.difference !== "0.00") return { ...empty, status: "unavailable" as const };
  const recorded = new Map(report.series.map((row) => [row.date,row]));
  let closing = decimalToMinor(report.reconciliation.openingBalance);
  const rows = forecast.daily.filter((row) => row.date <= report.range.to).map((row) => {
    const day = recorded.get(row.date);
    closing += decimalToMinor(day?.net ?? "0.00");
    return { date: row.date, forecastInflow: row.inflow, actualInflow: day?.inflow ?? "0.00",
      forecastOutflow: row.outflow, actualOutflow: day?.outflow ?? "0.00", forecastClosing: row.closing,
      actualClosing: formatMinor(closing), closingError: formatMinor(decimalToMinor(row.closing)-closing) };
  });
  const metrics = {
    inflow: measureErrors(rows.map((r) => ({ predicted: decimalToMinor(r.forecastInflow), actual: decimalToMinor(r.actualInflow) }))),
    outflow: measureErrors(rows.map((r) => ({ predicted: decimalToMinor(r.forecastOutflow), actual: decimalToMinor(r.actualOutflow) }))),
    closing: measureErrors(rows.map((r) => ({ predicted: decimalToMinor(r.forecastClosing), actual: decimalToMinor(r.actualClosing) }))),
  };
  return { rows, metrics, status: report.range.to === forecast.to ? "complete" as const : "partial" as const };
}

export function runCashSalesBacktest(businessId: number) {
  return db.transaction(async (tx) => {
    const { cutoff, origin, timezone } = await forecastClock(tx,businessId);
    const position = await getCashPosition(businessId,tx);
    const lastComplete = shiftDay(origin,-1);
    const first = position.openingDate ?? origin;
    const history = await salesObservations(tx,businessId,cutoff,timezone,shiftDay(origin,-(salesWindow+28)),lastComplete);
    return { currency: position.currency, firstLedgerDay: position.openingDate, actualThrough: lastComplete,
      ...backtestCashSales(history,first,lastComplete) };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export async function backtestMatureSnapshots(businessId: number, horizon: ForecastHorizon) {
  const { origin } = await db.transaction((tx) => forecastClock(tx, businessId), { accessMode: "read only" });
  const through = shiftDay(origin, -1);
  const earliest = shiftDay(origin, -365);
  const saved = await db.selectDistinctOn([snapshots.originDate], { id: snapshots.id, forecast: snapshots.forecast })
    .from(snapshots).where(and(eq(snapshots.businessId, businessId), eq(snapshots.horizon, horizon),
      sql`${snapshots.originDate} >= ${earliest} AND ${snapshots.originDate} < ${through}
        AND ${snapshots.forecast}->>'to' <= ${through}`))
    .orderBy(desc(snapshots.originDate), desc(snapshots.id)).limit(30);
  const windows: { id: number; model: string; from: string; to: string }[] = [];
  type ComparedRow = Awaited<ReturnType<typeof compareCashForecast>>["rows"][number];
  const results = new Map<string, ComparedRow[]>();
  let boundary = origin;
  for (const row of saved) {
    const { forecast } = row;
    if (forecast.to >= boundary || forecast.from <= forecast.origin || forecast.daily.length !== daysBetween(forecast.from, forecast.to) + 1) continue;
    const comparison = await compareCashForecast(businessId, row.id);
    if (comparison.status !== "complete" || comparison.rows.length !== forecast.daily.length) continue;
    const group = results.get(forecast.modelVersion) ?? [];
    group.push(...comparison.rows);
    results.set(forecast.modelVersion, group);
    windows.push({ id: row.id, model: forecast.modelVersion, from: forecast.from, to: forecast.to });
    boundary = forecast.from;
    if (windows.length >= 6) break;
  }
  return { through, earliest, horizon, windows, models: [...results.entries()].map(([model, rows]) => ({
    model, inflow: measureErrors(rows.map((row) => ({ predicted: decimalToMinor(row.forecastInflow), actual: decimalToMinor(row.actualInflow) }))),
    outflow: measureErrors(rows.map((row) => ({ predicted: decimalToMinor(row.forecastOutflow), actual: decimalToMinor(row.actualOutflow) }))),
    closing: measureErrors(rows.map((row) => ({ predicted: decimalToMinor(row.forecastClosing), actual: decimalToMinor(row.actualClosing) }))),
  })) };
}
