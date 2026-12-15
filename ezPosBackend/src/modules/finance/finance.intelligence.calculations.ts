import { decimalToMinor, formatMinor } from "../../utils/money.js";
import { daysBetween, shiftDay } from "./finance.forecast.calculations.js";

export type CapitalEvidence = {
  date: string | null; inventory: string; receivables: string; tradePayables: string;
  cogs: string; creditSales: string; tradePurchases: string; ambiguousAR: number; ambiguousAP: number;
};
const ratio = (numerator: bigint, denominator: bigint) => denominator <= 0n ? null : Number(numerator * 100n / denominator) / 100;
const zero = { inventory: "0.00", receivables: "0.00", tradePayables: "0.00", cogs: "0.00", creditSales: "0.00", tradePurchases: "0.00", ambiguousAR: 0, ambiguousAP: 0 };

export function analyzeCashCycle(rows: CapitalEvidence[], from: string, to: string, openingDate: string | null, currencySupported: boolean) {
  const days = daysBetween(from, to) + 1;
  const start = rows.find((row) => row.date === null) ?? zero;
  const daily = new Map(rows.map((row) => [row.date, row]));
  let inventory = decimalToMinor(start.inventory);
  let receivables = decimalToMinor(start.receivables);
  let payables = decimalToMinor(start.tradePayables);
  let inventorySum = 0n, receivablesSum = 0n, payablesSum = 0n;
  let cogs = 0n, creditSales = 0n, tradePurchases = 0n;
  let negativeInventory = inventory < 0n, negativeReceivables = receivables < 0n, negativePayables = payables < 0n;
  const ambiguousAR = rows.some((row) => row.ambiguousAR > 0);
  const ambiguousAP = rows.some((row) => row.ambiguousAP > 0);
  for (let date = from; date <= to; date = shiftDay(date, 1)) {
    const row = daily.get(date) ?? zero;
    inventory += decimalToMinor(row.inventory);
    receivables += decimalToMinor(row.receivables);
    payables += decimalToMinor(row.tradePayables);
    negativeInventory ||= inventory < 0n;
    negativeReceivables ||= receivables < 0n;
    negativePayables ||= payables < 0n;
    inventorySum += inventory;
    receivablesSum += receivables;
    payablesSum += payables;
    cogs += decimalToMinor(row.cogs);
    creditSales += decimalToMinor(row.creditSales);
    tradePurchases += decimalToMinor(row.tradePurchases);
  }
  const covered = currencySupported && openingDate !== null && openingDate <= from;
  const dimensions = [
    { key: "dio", name: "Inventory days", balance: inventorySum, volume: cogs, basis: "Net posted cost of goods sold", reliable: !negativeInventory },
    { key: "dso", name: "Receivable days", balance: receivablesSum, volume: creditSales, basis: "Net credit billings posted to receivables", reliable: !negativeReceivables && !ambiguousAR },
    { key: "dpo", name: "Supplier payable days", balance: payablesSum, volume: tradePurchases, basis: "Net goods receipts and returns posted to trade payables", reliable: !negativePayables && !ambiguousAP },
  ].map(({ key, name, balance, volume, basis, reliable }) => ({
    key, name, basis, average: covered && reliable ? formatMinor(balance / BigInt(days)) : null,
    turnover: covered && reliable ? formatMinor(volume) : null,
    days: covered && reliable ? ratio(balance, volume) : null,
    reason: !currencySupported ? "A common ledger currency is required." : !covered ? "The ledger does not cover this full period." :
      !reliable ? "Negative balances or unattributed postings require reconciliation." : volume <= 0n ? "No positive turnover on the matching basis." : null,
  }));
  const [dio, dso, dpo] = dimensions.map((row) => row.days);
  return { from, to, days, dimensions, cycleDays: dio == null || dso == null || dpo == null ? null : Number((dio + dso - dpo).toFixed(2)),
    end: { inventory: currencySupported && !negativeInventory ? formatMinor(inventory) : null,
      receivables: currencySupported && !ambiguousAR && receivables >= 0n ? formatMinor(receivables) : null,
      tradePayables: currencySupported && !ambiguousAP && payables >= 0n ? formatMinor(payables) : null } };
}

export function operatingRunway(months: { month: string; inflow: string; outflow: string; complete: boolean }[], available: string | null) {
  const monthly = months.map((month) => ({ ...month, net: formatMinor(decimalToMinor(month.inflow) - decimalToMinor(month.outflow)) }));
  const burns = monthly.map((month) => -decimalToMinor(month.net));
  const complete = months.length === 3 && months.every((month) => month.complete);
  const positive = burns.every((burn) => burn > 0n);
  const sorted = [...burns].sort((a, b) => a > b ? 1 : a < b ? -1 : 0);
  const representative = complete && positive && sorted[2]! <= sorted[0]! * 2n;
  const aggregate = burns.reduce((sum, burn) => sum + burn, 0n);
  const average = complete ? formatMinor(aggregate > 0n ? (aggregate + 1n) / 3n : 0n) : null;
  const runwayMonths = representative && available !== null ? ratio(decimalToMinor(available) * 3n, aggregate) : null;
  const reason = !complete ? "Three complete months of reconciled, classified cash flows are needed." : aggregate <= 0n ?
    "Net operating cash burn is zero or negative over the period." : !representative ? "Operating burn was inconsistent across the three months." :
      available === null ? "Verified available cash is needed to estimate runway." : null;
  return { monthly, averageMonthlyBurn: average, runwayMonths, reason };
}

export function currentLiquidity(assets: bigint, quickAssets: bigint, available: string | null, liabilities: bigint, blockers: string[]) {
  const supported = blockers.length === 0;
  const cash = available === null ? null : decimalToMinor(available);
  return { currentAssets: supported ? formatMinor(assets) : null, currentLiabilities: supported ? formatMinor(liabilities) : null,
    workingCapital: supported ? formatMinor(assets - liabilities) : null, currentRatio: supported ? ratio(assets, liabilities) : null,
    quickRatio: supported && cash !== null ? ratio(quickAssets + cash, liabilities) : null,
    cashRatio: supported && cash !== null ? ratio(cash, liabilities) : null, reasons: blockers };
}
