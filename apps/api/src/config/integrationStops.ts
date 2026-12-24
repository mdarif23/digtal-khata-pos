/** Emergency rollout controls. Comma-separated business IDs, or * for all.
 * Check on the API and worker. Never suppress receipts for existing orders.
 */
export function integrationPaused(
  action: "KEYS" | "EXPORTS" | "CUSTOMERS" | "ORDERS",
  businessId: number,
): boolean {
  return (process.env["EZPOS_PAUSE_" + action] ?? "").split(",")
    .some(value => value.trim() === "*" || value.trim() === String(businessId));
}
