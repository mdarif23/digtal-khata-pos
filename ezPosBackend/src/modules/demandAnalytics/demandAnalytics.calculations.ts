export const demandWindows = [7, 14, 30, 60, 90] as const;
export const forecastHorizons = [7, 14, 30, 60, 90] as const;

export type DemandWindow = typeof demandWindows[number];
export type ForecastHorizon = typeof forecastHorizons[number];

const stockTolerance = 1e-8;

export interface DailyDemandEvidence {
  day: string;
  grossUnits: number | null;
  retainedUnits: number | null;
  restockedUnits: number;
  recordedSaleOutflow: number;
  refundUncertain: boolean;
  undatedSales: boolean;
  replayReconciled: boolean;
  firstStockDay: string | null;
  minOnHand: number | null;
  maxOnHand: number | null;
  expiryOrHoldRisk: boolean;
  locationActivity: boolean;
}

function classifyDay(evidence: DailyDemandEvidence) {
  const { grossUnits, recordedSaleOutflow, replayReconciled, firstStockDay, minOnHand, maxOnHand } = evidence;
  if (!replayReconciled || firstStockDay === null || minOnHand === null || maxOnHand === null ||
    !Number.isFinite(minOnHand) || !Number.isFinite(maxOnHand)) {
    return { availability: "unknown", reason: "unreconciled_inventory" } as const;
  }
  if (evidence.undatedSales || (grossUnits !== null && finiteQuantity(grossUnits) === null) ||
    finiteQuantity(recordedSaleOutflow) === null || Math.abs((grossUnits ?? 0) - recordedSaleOutflow) > stockTolerance) {
    return { availability: "unknown", reason: "incomplete_sale_evidence" } as const;
  }
  if (evidence.day < firstStockDay) {
    return { availability: "before_first_stock", reason: "before_first_stock" } as const;
  }
  if (maxOnHand <= stockTolerance) {
    return { availability: "stockout", reason: "no_physical_stock" } as const;
  }
  if (minOnHand <= stockTolerance) {
    return { availability: "partial_stockout", reason: "physical_stock_reached_zero" } as const;
  }
  if (evidence.expiryOrHoldRisk) {
    return { availability: "unknown", reason: "expiry_or_hold" } as const;
  }
  if (!evidence.locationActivity) {
    return { availability: "unknown", reason: "operating_status_unknown" } as const;
  }
  return { availability: "in_stock", reason: "reconciled_stock_and_activity" } as const;
}

export function prepareDemandDay(evidence: DailyDemandEvidence) {
  const { availability, reason } = classifyDay(evidence);
  return {
    day: evidence.day,
    availability,
    reason,
    grossUnits: finiteQuantity(evidence.grossUnits) ?? (availability === "in_stock" ? 0 : null),
    retainedUnits: evidence.refundUncertain
      ? null
      : finiteQuantity(evidence.retainedUnits) ?? (availability === "in_stock" ? 0 : null),
    restockedUnits: finiteQuantity(evidence.restockedUnits),
    refundUncertain: evidence.refundUncertain,
  };
}

export type DemandDay = ReturnType<typeof prepareDemandDay>;

export function eligibleDemand(day: DemandDay): number | null {
  return day.availability === "in_stock" ? finiteQuantity(day.grossUnits) : null;
}

function finiteQuantity(quantity: number | null) {
  return quantity !== null && Number.isFinite(quantity) && quantity >= 0 ? quantity : null;
}

export function dailyVelocity(units: number, observationDays: number | null) {
  return observationDays !== null && observationDays > 0 ? finiteQuantity(units / observationDays) : null;
}

/** Days arrive in local calendar order, including gaps. Forecast a constant daily rate. */
export function calculateBaselines(days: readonly DemandDay[], window: DemandWindow, horizon: ForecastHorizon) {
  const recentDays = days.slice(-window);
  const observations = recentDays.map(eligibleDemand).filter((units) => units !== null);
  const minimumEligibleDays = Math.max(7, Math.ceil(window / 2));
  const eligibleDays = observations.length;
  const average = dailyVelocity(observations.reduce((sum, units) => sum + units, 0), eligibleDays);
  const last = observations.at(-1);
  const sufficient = eligibleDays >= minimumEligibleDays && average !== null && last !== undefined &&
    finiteQuantity(average * horizon) !== null && finiteQuantity(last * horizon) !== null;
  const lastObservation = sufficient ? last : null;
  const dailyAverage = sufficient ? average : null;

  return {
    status: sufficient ? "baseline" as const : "insufficient_data" as const,
    window,
    horizon,
    eligibleDays,
    minimumEligibleDays,
    nonzeroDays: observations.filter((units) => units > 0).length,
    stockoutDays: recentDays.filter((day) => day.availability === "stockout" || day.availability === "partial_stockout").length,
    unknownDays: recentDays.filter((day) => day.availability === "unknown").length,
    beforeFirstStockDays: recentDays.filter((day) => day.availability === "before_first_stock").length,
    naive: { dailyUnits: lastObservation, horizonUnits: lastObservation === null ? null : lastObservation * horizon },
    movingAverage: { dailyUnits: dailyAverage, horizonUnits: dailyAverage === null ? null : dailyAverage * horizon },
  };
}
