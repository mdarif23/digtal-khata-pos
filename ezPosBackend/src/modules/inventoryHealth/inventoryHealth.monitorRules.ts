import { z } from "zod";

export const alertKinds = [
  "dead_stock", "dead_capital", "high_value_slow", "overstock", "upcoming_expiry",
  "expired", "quarantine", "recall", "markdown", "claim_due", "declining_score", "transfer", "purchase_overstock",
] as const;

export const costAlertKinds = ["dead_capital", "high_value_slow", "declining_score"] as const;
export type AlertKind = typeof alertKinds[number];

export const alertSettingsSchema = z.object({
  enabled: z.array(z.enum(alertKinds)).max(alertKinds.length).refine((items) => new Set(items).size === items.length),
  cooldownHours: z.number().int().min(1).max(720),
  highValue: z.number().positive().max(1e12),
  capitalIncreasePercent: z.number().positive().max(500),
  coverageDays: z.number().int().min(7).max(365),
  expiryDays: z.number().int().min(1).max(90),
  scoreDrop: z.number().int().min(1).max(100),
  summary: z.enum(["off", "daily", "weekly"]),
  emailSummary: z.boolean(),
}).strict();

export type AlertSettings = z.infer<typeof alertSettingsSchema>;

export const defaultAlertSettings: AlertSettings = {
  enabled: [], cooldownHours: 72, highValue: 5000, capitalIncreasePercent: 20,
  coverageDays: 30, expiryDays: 30, scoreDrop: 10, summary: "off", emailSummary: false,
};

export function shouldNotify(fingerprint: string, previous: { lastFingerprint: string | null; sentAt: string | null } | undefined,
  asOf: Date, cooldownHours: number) {
  return fingerprint !== previous?.lastFingerprint &&
    (!previous?.sentAt || asOf.getTime() - Date.parse(previous.sentAt) >= cooldownHours * 3_600_000);
}

export const alertLabels: Record<AlertKind, string> = {
  dead_stock: "New dead stock", dead_capital: "Dead stock capital increased", high_value_slow: "High-value slow stock",
  overstock: "Overstock", upcoming_expiry: "Upcoming expiry", expired: "Expired inventory",
  quarantine: "Quarantined batch", recall: "Recalled lot", markdown: "Clearance review", claim_due: "Supplier return deadline",
  declining_score: "Inventory health score declined", transfer: "Stock transfer opportunities",
  purchase_overstock: "Purchases of excess stock",
};

export const alertBucket = (ratio: number) => String(Math.floor(Math.log2(Math.max(1, ratio))));
