import { stockAvailability, stockTolerance } from "../inventory/stockAvailability.js";
import { sampleStandardDeviation } from "./leadTime.calculations.js";
import type { calculateLeadTime } from "./leadTime.calculations.js";

export interface StockLot {
  batchId?: number;
  batchNumber?: string;
  unrestricted?: number;
  quantity: number;
  usable?: number;
  saleUntil?: string | null;
  expiryDate: string | null;
  expiryKnown: boolean;
}

export interface InboundSupply {
  restricted?: number;
  kind: "purchase" | "transfer";
  sourceId: number;
  lineId: number;
  quantity: number;
  expectedDate: string | null;
  confirmed: boolean;
  supplierResponse?: string | null;
}

const serviceFactors = { 90: 1.281552, 95: 1.644854, 97: 1.880794, 99: 2.326348 } as const;
export type SafetyStockPolicy =
  | { method: "unconfigured" }
  | { method: "fixed"; units: number }
  | { method: "buffer_days"; days: number }
  | { method: "statistical"; serviceLevel: keyof typeof serviceFactors };

interface PlanningInput {
  today: string;
  horizon: number;
  reviewDays: number;
  dailyDemand: number | null;
  dailyProfile?: readonly number[] | undefined;
  targetFloor?: number | undefined;
  confidence: "insufficient_data" | "low" | "medium";
  eligibleDemand: number[];
  onHand: number | null;
  onlineReserved: number;
  cardReserved: number;
  transferReserved?: number;
  lots: StockLot[];
  inbound: InboundSupply[];
  leadTime: ReturnType<typeof calculateLeadTime>;
  safetyStock: SafetyStockPolicy;
  orderMultiple: number;
  minimumOrderQuantity: number;
  maximumOrderQuantity: number | null;
}

function nextDay(day: string, days: number) {
  return new Date(Date.parse(day) + days * 86_400_000).toISOString().slice(0, 10);
}

function allocateLots(lots: StockLot[], requested: number) {
  let unmet = requested;
  for (const lot of lots) {
    if (unmet <= stockTolerance) break;
    const used = Math.min(unmet, lot.quantity);
    lot.quantity -= used;
    unmet -= used;
  }
  return unmet <= stockTolerance ? 0 : unmet;
}

function inboundTiming(supply: InboundSupply, today: string, end: string) {
  if (!supply.expectedDate) return "undated";
  if (!supply.confirmed) return "unconfirmed";
  if (supply.expectedDate < today) return "overdue";
  if (supply.expectedDate > end) return "outside_horizon";
  return "scheduled";
}

function safetyStock(input: PlanningInput) {
  const policy = input.safetyStock;
  switch (policy.method) {
    case "unconfigured": return { ...policy, units: 0 };
    case "fixed": return policy;
    case "buffer_days": {
      const units = input.dailyDemand === null ? null : input.dailyDemand * policy.days;
      return { ...policy, units: Number.isFinite(units) ? units : null };
    }
    case "statistical": {
      if (input.dailyDemand === null || input.leadTime.days === null || input.confidence !== "medium" ||
        input.eligibleDemand.length < 20 || input.eligibleDemand.some((units) => units <= 0)) {
        return { ...policy, units: null };
      }
      const mean = input.eligibleDemand.reduce((sum, units) => sum + units / input.eligibleDemand.length, 0);
      const deviation = sampleStandardDeviation(input.eligibleDemand, mean)!;
      // Independent daily demand and supplier lead time. A configured lead time is fixed.
      const leadDeviation = input.leadTime.source === "historical" ? input.leadTime.full.standardDeviation ?? 0 : 0;
      const units = serviceFactors[policy.serviceLevel] *
        Math.hypot(deviation * Math.sqrt(input.leadTime.days), input.dailyDemand * leadDeviation);
      return { ...policy, units: Number.isFinite(units) ? units : null };
    }
  }
}

function simulateInventory(lots: StockLot[], dailyDemand: number, today: string, inbound: Map<string, number>, horizon: number,
  profile?: readonly number[]) {
  const days = [];
  for (let offset = 0; offset < horizon; offset++) {
    const day = nextDay(today, offset);
    const demand = profile?.[offset] ?? dailyDemand;
    let expired = 0;
    let pastCutoff = 0;
    for (const lot of lots) {
      if (lot.expiryDate !== null && lot.expiryDate < day) {
        expired += lot.quantity;
        lot.quantity = 0;
      } else if (lot.saleUntil && lot.saleUntil < day) {
        pastCutoff += lot.quantity;
        lot.quantity = 0;
      }
    }
    const received = inbound.get(day) ?? 0;
    if (received > 0) lots.push({ quantity: received, expiryDate: null, expiryKnown: false });
    const unmet = allocateLots(lots, demand);
    const ending = lots.reduce((sum, lot) => sum + lot.quantity, 0);
    days.push({ day, received, expired, pastCutoff, demand, unmet, ending });
  }
  return days;
}

function fitPurchaseQuantity(targetGap: number, orderMultiple: number, minimum: number, maximum: number | null) {
  if (targetGap <= stockTolerance) return { quantity: 0, packages: 0, constraint: null };
  const packages = Math.ceil((Math.max(targetGap, minimum) - stockTolerance) / orderMultiple);
  const quantity = Math.round(packages * orderMultiple * 1000) / 1000;
  if (!Number.isFinite(quantity) || quantity > 999_999_999.999 || quantity + 0.0005 < Math.max(targetGap, minimum) ||
    quantity <= 0 || (maximum !== null && quantity > maximum + stockTolerance)) {
    return { quantity: null, packages: null, constraint: "purchase_quantity_constraint" as const };
  }
  return { quantity, packages, constraint: null };
}

export function calculateReplenishment(input: PlanningInput) {
  const end = nextDay(input.today, input.horizon - 1);
  const inbound = input.inbound.map((supply) => ({ ...supply, timing: inboundTiming(supply, input.today, end) }));
  const scheduled = new Map<string, number>();
  for (const supply of inbound) {
    if (supply.timing === "scheduled" && supply.expectedDate) {
      scheduled.set(supply.expectedDate, (scheduled.get(supply.expectedDate) ?? 0) + Math.max(0, supply.quantity - (supply.restricted ?? 0)));
    }
  }

  const expired = input.lots.reduce((sum, lot) => sum +
    (lot.expiryDate !== null && lot.expiryDate < input.today ? lot.quantity : 0), 0);
  const lotQuantity = input.lots.reduce((sum, lot) => sum + lot.quantity, 0);
  const restricted = input.lots.reduce((sum, lot) => sum + (lot.expiryDate !== null && lot.expiryDate < input.today
    ? 0 : lot.quantity - (lot.usable ?? lot.quantity)), 0);
  const { reserved, sellable, available } = stockAvailability(input.onHand, expired + restricted, input.onlineReserved, input.cardReserved, input.transferReserved);
  const reconciled = input.onHand !== null && input.onHand >= 0 && Math.abs(input.onHand - lotQuantity) <= stockTolerance;
  const availability = {
    onHand: input.onHand, expired, restricted, reserved, sellable: reconciled ? sellable : null,
    available: reconciled ? available : null, reconciled,
  };
  const lots = input.lots.filter(({ expiryDate }) => expiryDate === null || expiryDate >= input.today)
    .map((lot) => ({ ...lot, quantity: lot.usable ?? lot.quantity }))
    .sort((a, b) => a.expiryDate === null ? (b.expiryDate === null ? 0 : 1) :
      b.expiryDate === null ? -1 : a.expiryDate.localeCompare(b.expiryDate));
  // Holds have no lot identity. Apply them to sellable layers once in FEFO order.
  allocateLots(lots, reserved);
  const buffer = safetyStock(input);
  const dailyDemand = input.dailyDemand;
  const days = reconciled && dailyDemand !== null
    ? simulateInventory(lots, dailyDemand, input.today, scheduled, input.horizon, input.dailyProfile)
    : [];
  const emptyDay = days.findIndex((day) => day.demand > 0 && day.ending <= stockTolerance);
  const stockout = reconciled && available <= stockTolerance
    ? { date: input.today, daysRemaining: 0, timing: "current" as const }
    : emptyDay >= 0 ? { date: days[emptyDay]!.day, daysRemaining: emptyDay + 1, timing: "projected" as const } : null;
  const cover = reconciled && dailyDemand !== null && dailyDemand > 0 ? available / dailyDemand : null;
  const leadDays = input.leadTime.days;
  const protectionDays = leadDays === null ? null : leadDays + input.reviewDays;
  let blockedBy: string | null = null;
  if (dailyDemand === null) blockedBy = "insufficient_demand";
  else if (!reconciled) blockedBy = "unreconciled_inventory";
  else if (reserved > sellable + stockTolerance) blockedBy = "commitments_exceed_sellable_stock";
  else if (leadDays === null) blockedBy = "lead_time_unknown";
  else if (buffer.units === null) blockedBy = "safety_stock_evidence_insufficient";
  else if (protectionDays! > input.horizon) blockedBy = "forecast_horizon_too_short";

  const forecastThrough = (count: number) => input.dailyProfile
    ? input.dailyProfile.slice(0, count).reduce((sum, units) => sum + units, 0)
    : (dailyDemand ?? 0) * count;
  const reorderPoint = dailyDemand === null || leadDays === null || leadDays > input.horizon || buffer.units === null
    ? null : Math.max(input.targetFloor ?? 0, forecastThrough(leadDays) + buffer.units);
  const target = dailyDemand === null || protectionDays === null || protectionDays > input.horizon || buffer.units === null
    ? null : Math.max(input.targetFloor ?? 0, forecastThrough(protectionDays) + buffer.units);
  const protectedDays = blockedBy === null ? days.slice(0, protectionDays!) : [];
  const position = blockedBy === null
    ? Math.max(0, protectedDays.reduce((units, day) => units + day.received - day.expired - day.pastCutoff, available))
    : null;
  const targetGap = target !== null && position !== null ? Math.max(0, target - position) : null;
  const threshold = Math.max(buffer.units ?? 0, input.targetFloor ?? 0);
  const breach = buffer.units === null ? -1 : days.findIndex((day) => day.ending <= threshold + stockTolerance);
  const timeToBuffer = buffer.units === null || !reconciled ? null :
    available <= threshold + stockTolerance ? 0 : breach < 0 ? null : breach + 1;
  const orderBy = targetGap !== null && targetGap > stockTolerance && timeToBuffer !== null && leadDays !== null
    ? nextDay(input.today, Math.max(0, timeToBuffer - leadDays)) : null;
  const beforeNewReceipt = stockout !== null && leadDays !== null &&
    (stockout.timing === "current" || stockout.daysRemaining <= leadDays);
  const fitted = targetGap === null ? null :
    fitPurchaseQuantity(targetGap, input.orderMultiple, input.minimumOrderQuantity, input.maximumOrderQuantity);
  const urgency: "critical" | "high" | "medium" | "unknown" | "healthy" =
    stockout?.timing === "current" || beforeNewReceipt ? "critical" :
    orderBy === input.today ? "high" : orderBy ? "medium" : blockedBy ? "unknown" : "healthy";

  return {
    availability,
    inbound,
    projectedInventory: days,
    projectionAssumptions: {
      receipts: "start_of_day",
      demand: "full_day_including_today",
      reservationAllocation: "earliest_expiry_first",
    } as const,
    stockout,
    urgency,
    coverageDays: Number.isFinite(cover) ? cover : null,
    projectedUnmetUnits: days.length ? days.reduce((sum, day) => sum + day.unmet, 0) : null,
    hasUnknownShelfLife: lots.some(({ expiryKnown }) => !expiryKnown),
    safetyStock: buffer,
    recommendation: {
      status: blockedBy || fitted?.constraint ? "needs_review" as const :
        orderBy === input.today ? "order_now" as const :
          orderBy ? "order_later" as const : "monitor" as const,
      reason: blockedBy ?? fitted?.constraint ?? null,
      reviewDays: input.reviewDays,
      protectionDays,
      reorderPoint: Number.isFinite(reorderPoint) ? reorderPoint : null,
      target: Number.isFinite(target) ? target : null,
      position,
      targetGap: Number.isFinite(targetGap) ? targetGap : null,
      orderBy,
      stockoutBeforeNewReceipt: beforeNewReceipt,
      quantity: orderBy ? fitted?.quantity ?? null : targetGap === 0 ? 0 : null,
      packages: orderBy ? fitted?.packages ?? null : targetGap === 0 ? 0 : null,
    },
  };
}
