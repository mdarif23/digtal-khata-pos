export type BatchEvidence = {
  productName: string; manufacturer: string | null; manufacturerLotNumber: string | null;
  quantityRemaining: number; quarantinedQuantity: number; recalled: boolean; daysRemaining: number | null;
};

export function suggestClaim(b: BatchEvidence, canClaim: boolean, outstanding: number) {
  if (!canClaim || outstanding > 1e-8 || b.quantityRemaining <= 0) return null;
  const days = b.daysRemaining;
  const reason = b.recalled ? "Manufacturer recall"
    : days !== null && days < 0 ? "Expired stock"
    : b.quarantinedQuantity > 0 ? "Quality hold"
    : days !== null && days <= 30 ? (days === 0 ? "Expires today" : "Expires in " + days + (days === 1 ? " day" : " days"))
    : null;
  if (!reason) return null;
  return { reason, units: reason === "Quality hold" ? Math.min(b.quantityRemaining, b.quarantinedQuantity) : b.quantityRemaining };
}

export function recallDraft(b: BatchEvidence, invoice: string) {
  if (!b.recalled || !b.manufacturerLotNumber) return null;
  const product = [b.manufacturer, b.productName].filter(Boolean).join(" ");
  return "Recall notice for invoice " + invoice + ". We recorded a purchase of " + product +
    ", lot " + b.manufacturerLotNumber + ". Please check the lot on the package. Stop using affected items and keep them separate. Contact the store where you purchased them for instructions, even if the lot is hard to read.";
}

// Assume the remaining units would sell at list price, with zero salvage for expired units.
export function recoveryScenario(net: number, profit: number, reduction: number, expiryPercent: number) {
  const share = expiryPercent / 100;
  return { avoidedWriteOff: (net - profit) * share, incremental: net - (net + reduction) * (1 - share),
    breakEven: net + reduction > 0 ? 100 * reduction / (net + reduction) : null };
}
