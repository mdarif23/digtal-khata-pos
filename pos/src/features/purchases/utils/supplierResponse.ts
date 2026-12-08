import type { SupplierResponseStatus } from "../purchase.types.js";

/**
 * Supplier response display (Phase P5). The response is a SEPARATE status
 * concept from the receiving status — these labels make the distinction
 * obvious on the list and in the drawer.
 */

export const SUPPLIER_RESPONSE_LABELS: Record<SupplierResponseStatus, string> = {
  awaiting_response: "Awaiting response",
  accepted: "Supplier accepted",
  rejected: "Supplier rejected",
  changes_requested: "Changes requested",
  partially_accepted: "Partially accepted",
};

/** Tailwind chip classes, matching the list's StatusBadge tone convention. */
export const SUPPLIER_RESPONSE_TONE_CLASS: Record<SupplierResponseStatus, string> = {
  awaiting_response: "bg-muted text-muted-foreground",
  accepted: "bg-success/10 text-success",
  rejected: "bg-destructive/10 text-destructive",
  changes_requested: "bg-warning/10 text-warning",
  partially_accepted: "bg-sky-100 text-sky-800",
};
