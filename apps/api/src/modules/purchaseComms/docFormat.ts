/**
 * Formatting/escaping helpers for the server-rendered purchase order
 * document. Mirrors the frontend's
 * `apps/web-pos/src/features/receipt-settings/renderers/shared.ts` so the HTML the
 * browser previews and prints and the HTML Puppeteer turns into the
 * download/email PDF are formatted identically. Keep both sides in sync —
 * they cannot import each other across apps.
 */

const CURRENCY_SYMBOLS: Record<string, string> = {
  BDT: "৳",
  USD: "$",
  EUR: "€",
  GBP: "£",
  INR: "₹",
  NPR: "रू",
  PKR: "₨",
  AED: "د.إ",
  SAR: "﷼",
};

export function currencySymbol(currency: string | null | undefined): string {
  if (!currency) return "৳";
  return CURRENCY_SYMBOLS[currency.toUpperCase()] ?? `${currency} `;
}

export function formatMoney(
  value: number | string | null | undefined,
  currency: string | null | undefined,
): string {
  const n = Number(value) || 0;
  return `${currencySymbol(currency)}${n.toLocaleString("en-BD", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

/** PO documents show dates only (no time) — English medium format. */
export function formatDocumentDate(
  date: string | Date | null | undefined,
): string {
  if (date === null || date === undefined || date === "") return "—";
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString("en-GB", { dateStyle: "medium" });
}

/** Escape untrusted text for interpolation into the document HTML. */
export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Escapes a data URL (the business logo is stored as a validated base64
 * data URL on `businesses.logoUrl`) for use inside an HTML attribute.
 */
export function escapeAttr(value: unknown): string {
  return escapeHtml(value);
}
