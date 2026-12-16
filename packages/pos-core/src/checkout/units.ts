/** Return complete packs only. The unconverted remainder stays in stock. */
export function wholePackages(quantity: number, currentFactor: number, targetFactor: number) {
  const base = Number(quantity) * currentFactor;
  const packs = Math.floor(base / (targetFactor > 0 ? targetFactor : 1));
  return Number.isFinite(packs) && packs >= 1 ? packs : null;
}
