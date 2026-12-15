import { sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { SSL_SETTLEMENT_PAYABLE_ACCOUNT, STEADFAST_CUSTOMER_REFUNDS_PAYABLE_ACCOUNT, STEADFAST_SETTLEMENT_PAYABLE_ACCOUNT } from "../../db/schema/sslcommerzPayouts.js";
import type { Tx } from "../../services/audit.js";
import { getAccountBalances, SSLCOMMERZ_CLEARING_CODE, STEADFAST_CLEARING_CODE } from "../../services/ledger.js";
import { decimalToMinor, formatMinor } from "../../utils/money.js";
import { getActualCashFlow } from "./finance.actualCash.service.js";
import { assessCashRisk } from "./finance.cashRisk.calculations.js";
import { getCashReservePolicy } from "./finance.cashRisk.service.js";
import { readFinancingPortfolio } from "./finance.financing.service.js";
import { shiftDay } from "./finance.forecast.calculations.js";
import { generateCashForecastWithPosition } from "./finance.forecast.service.js";
import { analyzeCashCycle, currentLiquidity, operatingRunway, type CapitalEvidence } from "./finance.intelligence.calculations.js";
import { readLocationLiquidity } from "./finance.locationLiquidity.service.js";

function readCapitalEvidence(tx: Tx, businessId: number, from: string, to: string) {
  return tx.execute<CapitalEvidence>(sql`
    WITH evidence AS (
      SELECT CASE WHEN j.entry_date>=${from}::date THEN j.entry_date::text END AS date,a.code,
        l.debit-l.credit AS amount,coalesce(original.source_type,j.source_type,'manual') AS source,l.description
      FROM journal_entries j JOIN journal_entry_lines l ON l.business_id=j.business_id AND l.entry_id=j.id
      JOIN chart_of_accounts a ON a.business_id=j.business_id AND a.id=l.account_id AND a.is_system
      LEFT JOIN journal_entries original ON original.business_id=j.business_id AND original.id=j.reversal_of_entry_id
      WHERE j.business_id=${businessId} AND j.status IN ('posted','reversed') AND j.entry_date<=${to}::date
        AND a.code IN ('1040','1050','2010','5010')
    ), classified AS (
      SELECT *, (source IN ('purchase_receive','purchase_payment','purchase_return','supplier_advance_allocation')
                    OR (source='opening' AND description='Opening supplier payables')) AS trade_ap,
        (source IN ('sale','sale_due_collection','sale_refund','sale_delivery_fee_adjustment','receivable_write_off')
                    OR (source='opening' AND description='Opening customer receivables')) AS trade_ar
      FROM evidence
    )
    SELECT date,coalesce(sum(amount) FILTER (WHERE code='1050'),0)::text AS inventory,
      coalesce(sum(amount) FILTER (WHERE code='1040'),0)::text AS receivables,
      coalesce(-sum(amount) FILTER (WHERE code='2010' AND trade_ap),0)::text AS "tradePayables",
      coalesce(sum(amount) FILTER (WHERE code='5010'),0)::text AS cogs,
      coalesce(sum(amount) FILTER (WHERE code='1040' AND source IN ('sale','sale_refund','sale_delivery_fee_adjustment')),0)::text AS "creditSales",
      coalesce(-sum(amount) FILTER (WHERE code='2010' AND source IN ('purchase_receive','purchase_return')),0)::text AS "tradePurchases",
      count(*) FILTER (WHERE code='1040' AND trade_ar IS NOT TRUE)::int AS "ambiguousAR",
      count(*) FILTER (WHERE code='2010' AND trade_ap IS NOT TRUE AND source NOT IN ('expense','expense_payment','asset','landed_cost'))::int AS "ambiguousAP"
    FROM classified GROUP BY date
  `).then((result) => result.rows);
}

const ordinaryCurrentAssets = new Set(["1040", "1045", "1050", SSLCOMMERZ_CLEARING_CODE, STEADFAST_CLEARING_CODE]);
const ordinaryCurrentLiabilities = new Set(["2010", "2020", "2030", "2040", "2050", "2060", "2070",
  SSL_SETTLEMENT_PAYABLE_ACCOUNT, STEADFAST_SETTLEMENT_PAYABLE_ACCOUNT, STEADFAST_CUSTOMER_REFUNDS_PAYABLE_ACCOUNT]);
const fixedAssets = new Set(["1080", "1081", "1082", "1090"]);
type HealthDimension = { name: string; state: "stable" | "review" | "unavailable"; metric: string | null; threshold: string; action: string; href: string };

function analyzeCurrentBalance(accounts: Awaited<ReturnType<typeof getAccountBalances>>, loans: Awaited<ReturnType<typeof readFinancingPortfolio>>,
  position: Awaited<ReturnType<typeof generateCashForecastWithPosition>>["position"]) {
  const reasons: string[] = [];
  let assets = 0n, liabilities = 0n, quick = 0n;
  if (!position.openingDate || position.openingDate > position.asOf || position.recordedCash === null) reasons.push("A consolidated recorded opening balance is required.");
  if (position.availableCash === null || position.restrictedCash !== "0.00") reasons.push("Cash restrictions or account availability need confirmation for current classification.");
  for (const row of accounts) {
    const balance = decimalToMinor(row.balance);
    if (balance === 0n) continue;
    if (row.isCash && row.type === "asset" && balance > 0n) assets += balance;
    else if (row.isCash && balance < 0n) reasons.push(`${row.name} is overdrawn. Confirm its liability classification.`);
    else if (row.type === "asset" && ordinaryCurrentAssets.has(row.code) && balance > 0n) {
      assets += balance;
      if (row.code === "1040") quick += balance;
    } else if (row.type === "liability" && ordinaryCurrentLiabilities.has(row.code) && balance < 0n) liabilities -= balance;
    else if (row.code === "2080" && row.type === "liability" && balance < 0n) {
      const amount = loans.reduce((sum, loan) => sum + decimalToMinor(loan.principalOutstanding ?? "0.00"), 0n);
      const canSplit = amount === -balance && loans.every((loan) => (loan.principalOutstanding === null || loan.principalOutstanding === "0.00") || loan.revision > 0);
      if (canSplit) {
        const until = shiftDay(position.asOf, 365);
        liabilities += loans.flatMap((loan) => loan.installments).reduce((sum, installment) =>
          sum + (installment.date <= until ? decimalToMinor(installment.principalDue) : 0n), 0n);
      } else reasons.push("The loans payable balance needs complete dated principal schedules and reconciliation.");
    } else if ((row.type === "asset" && !fixedAssets.has(row.code)) || row.type === "liability") {
      reasons.push(`${row.name} needs a confirmed current or non-current classification.`);
    }
  }
  return currentLiquidity(assets, quick, position.availableCash, liabilities, reasons);
}

function previousMonths(today: string) {
  const start = `${today.slice(0, 7)}-01`;
  return [3, 2, 1].map((offset) => {
    const first = new Date(`${start}T00:00:00Z`);
    first.setUTCMonth(first.getUTCMonth() - offset);
    const next = new Date(first);
    next.setUTCMonth(first.getUTCMonth() + 1);
    const from = first.toISOString().slice(0, 10);
    return { from, to: shiftDay(next.toISOString().slice(0, 10), -1), month: from.slice(0, 7) };
  });
}

async function historicalRunway(tx: Tx, businessId: number, today: string, available: string | null) {
  const months: Array<Parameters<typeof operatingRunway>[0][number] & { available: boolean }> = [];
  for (const { from, to, month } of previousMonths(today)) {
    const { report } = await getActualCashFlow(businessId, from, to, tx);
    const totals = report?.byCategory.operating;
    months.push({ month, inflow: totals?.inflow ?? "0.00", outflow: totals?.outflow ?? "0.00", available: Boolean(report),
      complete: Boolean(report && report.range.from === from && report.range.to === to && report.quality.unclassifiedEntries === 0 && report.reconciliation.difference === "0.00") });
  }
  const burn = operatingRunway(months, available);
  return { ...burn, monthly: burn.monthly.map((row, index) => months[index]!.available ? row : { ...row, inflow: null, outflow: null, net: null }) };
}

export async function getFinancialIntelligence(businessId: number, days: "30" | "60" | "90") {
  const { forecast, position, calendarRows } = await generateCashForecastWithPosition(businessId, days);
  const policy = await getCashReservePolicy(businessId, forecast.currency);
  const risk = assessCashRisk(forecast, position.asOf === forecast.origin ? position.availableCash : null, policy);
  const to = shiftDay(forecast.origin, -1);
  const from = shiftDay(to, 1 - Number(days));
  return db.transaction(async (tx) => {
    const evidence = await readCapitalEvidence(tx, businessId, from, forecast.origin);
    const accounts = await getAccountBalances(tx, businessId, { toDate: forecast.origin });
    const loans = await readFinancingPortfolio(tx, businessId, forecast.origin, forecast.origin);
    const burn = await historicalRunway(tx, businessId, forecast.origin, position.availableCash);
    const actual = await getActualCashFlow(businessId, from, to, tx);
    const historic = actual.report?.range.from === from && actual.report.range.to === to && actual.report.reconciliation.difference === "0.00";
    const currencySupported = position.recordedCash !== null && actual.reason !== "mixed_currency";
    const cycle = analyzeCashCycle(evidence.filter((row) => row.date === null || row.date <= to), from, to, position.openingDate, currencySupported);
    const { end } = analyzeCashCycle(evidence, from, forecast.origin, position.openingDate, currencySupported);
    const operating = Object.values(end).some((value) => value === null) ? null : formatMinor(decimalToMinor(end.inventory!) + decimalToMinor(end.receivables!) - decimalToMinor(end.tradePayables!));
    const workingCapital = analyzeCurrentBalance(accounts, loans, position);
    const liquidity = await readLocationLiquidity(tx, businessId, position, forecast, calendarRows, from, to, historic);
    const lastMonth = burn.monthly.at(-1);
    const overdue = (kind: "receivable" | "payable") => calendarRows.filter((row) => row.kind === kind && row.currency === forecast.currency && row.overdue);
    const exposure = (kind: "receivable" | "payable") => formatMinor(overdue(kind).reduce((total, row) => total + decimalToMinor(row.remaining), 0n));
    const datesIncomplete = (kind: "receivable" | "payable") => calendarRows.some((row) => row.kind === kind && (row.dueDate === null || row.currency !== forecast.currency));
    const dimensions: HealthDimension[] = [
      { name: "Reserve coverage", state: risk.reserve.currentCoveragePercent === null ? "unavailable" : risk.reserve.currentShortfall === "0.00" ? "stable" : "review",
        metric: risk.reserve.currentCoveragePercent === null ? null : `${risk.reserve.currentCoveragePercent}%`, threshold: "At least 100% of the configured reserve",
        action: "Review cash availability and the reserve target", href: "/finance/cash-risk" },
      { name: "Projected liquidity", state: risk.shortage.firstDate || risk.reserve.firstBreachDate ? "review" : risk.confidence.level === "supported" ? "stable" : "unavailable",
        metric: risk.shortage.firstDate ?? risk.reserve.firstBreachDate, threshold: "No projected shortage or reserve breach in the window",
        action: "Review the first risk date and its cash movements", href: "/finance/cash-risk" },
      ...(["receivable", "payable"] as const).map((kind): HealthDimension => ({
        name: kind === "receivable" ? "Customer collections" : "Supplier obligations", state: overdue(kind).length ? "review" : datesIncomplete(kind) || !position.openingDate ? "unavailable" : "stable",
        metric: position.openingDate ? `${forecast.currency} ${exposure(kind)}` : null, threshold: "No known overdue balances with complete due dates",
        action: kind === "receivable" ? "Follow up overdue balances and confirm missing due dates" : "Confirm supplier due dates and upcoming payments", href: "/finance/calendar",
      })),
      { name: "Operating cash flow", state: !lastMonth?.complete || lastMonth.net === null ? "unavailable" : decimalToMinor(lastMonth.net) < 0n ? "review" : "stable",
        metric: lastMonth?.complete && lastMonth.net !== null ? `${forecast.currency} ${lastMonth.net}` : null, threshold: "Nonnegative net operating cash flow in the last complete month",
        action: "Review operating receipts and payments", href: "/finance/cash-flow" },
    ];
    const known = dimensions.filter((row) => row.state !== "unavailable").length;
    return { asOf: forecast.origin, currency: forecast.currency, available: position.availableCash, recordedCash: position.recordedCash,
      workingCapital: { ...workingCapital, operating, ...end }, cycle,
      runway: { ...burn, forecastThrough: forecast.to, firstShortage: risk.shortage.firstDate, firstReserveBreach: risk.reserve.firstBreachDate,
        confidence: risk.confidence },
      health: { assessment: known === 0 ? "insufficient" : known < dimensions.length ? "preliminary" : "established", known, dimensions },
      liquidity,
    };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}
