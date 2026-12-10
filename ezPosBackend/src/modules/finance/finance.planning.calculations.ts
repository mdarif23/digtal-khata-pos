import { decimalToMinor, formatMinor } from "../../utils/money.js";
import type { CashForecast } from "./finance.forecast.calculations.js";

export type PlannedPayment = { date: string; amount: string };
export type CashCommitment = PlannedPayment & { id: string; label: string; basis: string };
export type PlanOption = { name: string; payments: PlannedPayment[] };
export type PlanningKind = "purchase" | "reinvestment" | "withdrawal";

const min = (left: bigint, right: bigint) => left < right ? left : right;
const positive = (value: bigint) => value < 0n ? 0n : value;
const total = (rows: PlannedPayment[]) => rows.reduce((sum, row) => sum + decimalToMinor(row.amount), 0n);

type PlanningRow = {
  date: string; inflow: bigint; outflow: bigint; committed: bigint; payment: bigint; proceeds: bigint;
  liquidityLow: bigint; availableLow: bigint; recordedClose: bigint; availableClose: bigint; room: bigint;
};

export function createCashPlan(forecast: CashForecast, available: string | null, reserve: bigint | null, commitments: CashCommitment[], unresolved: boolean) {
  const fundingFloor = reserve ?? 0n;
  const inWindow = (row: PlannedPayment) => row.date >= forecast.origin && row.date <= forecast.to;
  function project(payments: PlannedPayment[], proceeds: PlannedPayment[]) {
    if (available === null || forecast.opening === null) return [];
    let recorded = decimalToMinor(forecast.opening);
    let spendable = decimalToMinor(available);
    const calendar = [{ date: forecast.origin, inflow: "0.00", outflow: "0.00" }, ...forecast.daily];
    const adjustments = new Map<string, { committed: bigint; payment: bigint; proceeds: bigint }>();
    for (const [kind, rows] of [["committed", commitments], ["payment", payments], ["proceeds", proceeds]] as const) {
      for (const row of rows.filter(inWindow)) {
        const day = adjustments.get(row.date) ?? { committed: 0n, payment: 0n, proceeds: 0n };
        day[kind] += decimalToMinor(row.amount);
        adjustments.set(row.date, day);
      }
    }
    return calendar.map((day): PlanningRow => {
      const { committed, payment, proceeds: receipt } = adjustments.get(day.date) ?? { committed: 0n, payment: 0n, proceeds: 0n };
      const inflow = decimalToMinor(day.inflow);
      const outflow = decimalToMinor(day.outflow);
      const cashOut = outflow + committed + payment;
      const cashIn = inflow + receipt;
      const availableLow = spendable - cashOut;
      const recordedLow = recorded - cashOut;
      const liquidityLow = min(availableLow, recordedLow);
      recorded = recordedLow + cashIn;
      spendable = availableLow + cashIn;
      return { date: day.date, inflow, outflow, committed, payment, proceeds: receipt, liquidityLow, availableLow,
        recordedClose: recorded, availableClose: spendable, room: min(liquidityLow, availableLow - fundingFloor) };
    });
  }

  function evaluate(payments: PlannedPayment[] = [], proceeds: PlannedPayment[] = []) {
    const rows = project(payments, proceeds);
    const firstShortage = rows.find((day) => day.liquidityLow < 0n)?.date ?? null;
    const firstReserveBreach = reserve === null ? null : rows.find((day) => day.availableLow < reserve)?.date ?? null;
    const required = rows.reduce((lowest, row) => min(lowest, row.room), 0n);
    const closing = rows.at(-1);
    const outside = payments.filter((row) => !inWindow(row));
    const status = unresolved || rows.length === 0 ? "unavailable" : firstShortage || firstReserveBreach ? "breach"
      : outside.length > 0 ? "outside_horizon" : "within_model";
    let remainingRoom: bigint | undefined;
    const headroom = new Map<string, string>();
    if (!unresolved) {
      for (let index = rows.length - 1; index >= 0; index--) {
        const row = rows[index]!;
        remainingRoom = remainingRoom === undefined ? row.room : min(remainingRoom, row.room);
        headroom.set(row.date, formatMinor(positive(remainingRoom)));
      }
    }
    return {
      status, firstShortage, firstReserveBreach, fundingGap: closing ? formatMinor(-required) : null,
      closingAvailable: closing ? formatMinor(closing.availableClose) : null,
      minimumLiquidity: closing ? formatMinor(rows.reduce((value, row) => min(value, row.liquidityLow), rows[0]!.liquidityLow)) : null,
      immediatePayment: formatMinor(total(payments.filter((row) => row.date === forecast.origin))),
      futurePayment: formatMinor(total(payments.filter((row) => row.date > forecast.origin))),
      totalPayment: formatMinor(total(payments)), paymentsOutside: formatMinor(total(outside)), proceedsOutside: formatMinor(total(proceeds.filter((row) => !inWindow(row)))),
      daily: rows.map((row) => ({ date: row.date, inflow: formatMinor(row.inflow), outflow: formatMinor(row.outflow), committed: formatMinor(row.committed),
        payment: formatMinor(row.payment), proceeds: formatMinor(row.proceeds), recordedClose: formatMinor(row.recordedClose), availableClose: formatMinor(row.availableClose),
        shortage: row.liquidityLow < 0n, reserveBreach: reserve !== null && row.availableLow < reserve,
        capacityFromDate: headroom.get(row.date) ?? null })),
    };
  }

  const baseline = evaluate();
  return { baseline, evaluate, immediateCapacity: baseline.daily[0]?.capacityFromDate ?? null };
}
