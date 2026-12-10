import { sql } from "drizzle-orm";
import type { Tx } from "../../services/audit.js";
import { decimalToMinor, formatMinor } from "../../utils/money.js";
import type { getCashPosition } from "./finance.actualCash.service.js";
import type { getFinancialCalendar } from "./finance.calendar.service.js";
import type { CashForecast } from "./finance.forecast.calculations.js";

type Position = Awaited<ReturnType<typeof getCashPosition>>;
type Calendar = Awaited<ReturnType<typeof getFinancialCalendar>>;
type CashTag = { glAccountId: number; locationId: number | null; locationCount: number; untagged: boolean };
type Movement = { locationId: number | null; category: string; source: string; inflow: string; outflow: string };

export async function readLocationLiquidity(tx: Tx, businessId: number, position: Position, forecast: CashForecast,
  calendar: Calendar["dated"], from: string, to: string, historicCovered: boolean) {
  const [{ rows: locations }, { rows: tags }, { rows: movements }] = await Promise.all([
    tx.execute<{ id: number; name: string; status: string }>(sql`SELECT id,name,status FROM locations WHERE business_id=${businessId} ORDER BY name,id`),
    tx.execute<CashTag>(sql`
      SELECT l.account_id AS "glAccountId", min(l.location_id) AS "locationId", count(DISTINCT l.location_id)::int AS "locationCount",
        bool_or(l.location_id IS NULL) AS untagged
      FROM journal_entries j JOIN journal_entry_lines l ON l.entry_id=j.id AND l.business_id=j.business_id
      JOIN chart_of_accounts a ON a.id=l.account_id AND a.business_id=l.business_id AND a.is_cash
      WHERE j.business_id=${businessId} AND j.status IN ('posted','reversed') AND j.entry_date<=${position.asOf}::date
      GROUP BY l.account_id
    `),
    tx.execute<Movement>(sql`
      WITH considered AS (
        SELECT j.id,j.source_type, j.cash_flow_category, original.source_type AS original_source,
          bool_and(a.is_cash) AS cash_only, sum(l.debit-l.credit) FILTER (WHERE a.is_cash) AS net_cash
        FROM journal_entries j JOIN journal_entry_lines l ON l.entry_id=j.id AND l.business_id=j.business_id
        JOIN chart_of_accounts a ON a.id=l.account_id AND a.business_id=l.business_id
        LEFT JOIN journal_entries original ON original.id=j.reversal_of_entry_id AND original.business_id=j.business_id
        WHERE j.business_id=${businessId} AND j.status IN ('posted','reversed') AND j.entry_date BETWEEN ${from}::date AND ${to}::date
          AND j.source_type IS DISTINCT FROM 'opening'
        GROUP BY j.id, original.source_type
      ), lines AS (
        SELECT l.location_id, l.debit, l.credit, coalesce(j.original_source,j.source_type,'manual') AS source,
          CASE WHEN j.source_type='payment_account_transfer' OR j.original_source='payment_account_transfer' OR (j.cash_only AND j.net_cash=0)
            THEN 'transfer' ELSE j.cash_flow_category::text END AS category
        FROM considered j JOIN journal_entry_lines l ON l.entry_id=j.id AND l.business_id=${businessId}
        JOIN chart_of_accounts a ON a.id=l.account_id AND a.business_id=l.business_id AND a.is_cash
        WHERE j.source_type IS DISTINCT FROM 'sslcommerz_payout'
        UNION ALL
        SELECT NULL, greatest(j.net_cash,0),greatest(-j.net_cash,0),j.source_type,j.cash_flow_category::text
        FROM considered j WHERE j.source_type='sslcommerz_payout'
      )
      SELECT l.location_id AS "locationId",l.category,l.source,sum(l.debit)::text AS inflow,sum(l.credit)::text AS outflow
      FROM lines l WHERE l.debit<>0 OR l.credit<>0 GROUP BY l.location_id,l.category,l.source
    `),
  ]);
  const byAccount = new Map(tags.map((row) => [row.glAccountId, row]));
  const allocations = position.accounts.map((row) => {
    const tag = byAccount.get(row.glAccountId);
    const locationId = row.attribution === "individual" && tag?.locationCount === 1 && !tag.untagged ? tag.locationId : null;
    return { id: row.glAccountId, name: row.name, locationId, recorded: row.recordedBalance, available: row.availableBalance, currency: row.currency,
      reason: row.attribution !== "individual" ? "GL mapping does not identify one account" : locationId !== null ? "All posted cash lines identify this location"
        : (tag?.locationCount ?? 0) > 1 ? "Cash lines span locations" : "Cash lines lack complete location attribution" };
  });
  const calendarLocations = new Map(calendar.map((row) => [row.id, row.locationId]));
  const dated = forecast.events.filter((row) => row.confidence !== "recorded");
  const rows = [...locations, { id: null, name: "Shared or unallocated", status: "shared" }].map((location) => {
    const localAccounts = allocations.filter((row) => row.locationId === location.id);
    const scope = movements.filter((row) => row.locationId === location.id);
    const localEvents = dated.filter((row) => (calendarLocations.get(row.id) ?? null) === location.id);
    const sum = (items: string[]) => formatMinor(items.reduce((total, amount) => total + decimalToMinor(amount), 0n));
    const captured = localAccounts.filter((row) => row.currency === position.currency);
    const available = captured.length > 0 && captured.every((row) => row.available !== null || row.recorded === "0.00") && captured.length === localAccounts.length;
    const tagged = (kind: string, side: "inflow" | "outflow") => historicCovered ? sum(scope.filter((row) => row.category === kind).map((row) => row[side])) : null;
    const posted = (side: "inflow" | "outflow") => historicCovered ? sum(scope.filter((row) => row.category !== "transfer").map((row) => row[side])) : null;
    const netPayments = (source: string) => historicCovered ? formatMinor(scope.filter((row) => row.source === source)
      .reduce((total, row) => total + decimalToMinor(row.outflow) - decimalToMinor(row.inflow), 0n)) : null;
    const timeline = new Map<string, bigint>();
    for (const event of localEvents) timeline.set(event.date, (timeline.get(event.date) ?? 0n) + decimalToMinor(event.amount) * (event.direction === "in" ? -1n : 1n));
    let netRequired = 0n, peak = 0n;
    let peakDate: string | null = null;
    for (const [date, net] of [...timeline.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      netRequired += net;
      if (netRequired > peak) { peak = netRequired; peakDate = date; }
    }
    return { ...location, accounts: localAccounts, recorded: position.recordedCash === null ? null : sum(captured.flatMap((row) => row.recorded ?? [])),
      available: position.recordedCash !== null && available ? sum(captured.map((row) => row.available ?? "0.00")) : null,
      receipts: posted("inflow"), payments: posted("outflow"), operatingPayments: tagged("operating", "outflow"),
      supplierPayments: netPayments("purchase_payment"), payrollPayments: netPayments("payroll_payment"),
      transfersIn: tagged("transfer", "inflow"), transfersOut: tagged("transfer", "outflow"),
      plannedReceipts: sum(localEvents.filter((row) => row.direction === "in").map((row) => row.amount)),
      plannedPayments: sum(localEvents.filter((row) => row.direction === "out").map((row) => row.amount)),
      peakScheduledCashNeed: formatMinor(peak), peakDate };
  });
  return { from, to, forecastThrough: forecast.to, rows };
}
