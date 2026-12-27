/**
 * Money helpers for the Finance & Growth ledger.
 *
 * Strategy (approved architecture §7.6): ledger columns are numeric(14,2)
 * mapped as strings — money never crosses a JS-float boundary on the
 * financial spine. Amounts arriving at the service edge (zod-validated
 * numbers) are converted to integer POISHA (1 taka = 100 poisha) for
 * comparison/arithmetic and serialized back with toMoneyString().
 *
 * This mirrors the integer-poisha convention already used by sale payment
 * validation (src/modules/sales/sales.validation.ts).
 */

/** Round a 2dp-intended JS number to integer poisha (half-up). */
export function toPoisha(amount: number): number {
  return Math.round((amount + Number.EPSILON) * 100);
}

/** Integer poisha → canonical numeric-literal string for numeric(14,2). */
export function poishaToMoneyString(poisha: number): string {
  const sign = poisha < 0 ? "-" : "";
  const abs = Math.abs(poisha);
  const taka = Math.floor(abs / 100);
  const paisa = abs % 100;
  return `${sign}${taka}.${String(paisa).padStart(2, "0")}`;
}

/** 2dp JS number → canonical numeric-literal string. */
export function toMoneyString(amount: number): string {
  return poishaToMoneyString(toPoisha(amount));
}

/** Convert a database decimal amount on the two-place money grid to minor units. */
export function decimalToMinor(value: string): bigint {
  const [whole = "0", fraction = ""] = value.replace(/^-/, "").split(".");
  const digits = fraction.padEnd(2, "0");
  const amount = BigInt(whole) * 100n + BigInt(digits.slice(0,2)) + ((digits[2] ?? "0") >= "5" ? 1n : 0n);
  return value.startsWith("-") ? -amount : amount;
}

export function formatMinor(value: bigint): string {
  const abs = value < 0n ? -value : value;
  return `${value < 0n ? "-" : ""}${abs / 100n}.${String(abs % 100n).padStart(2, "0")}`;
}

/**
 * Assert an amount is a finite, non-negative value expressible in 2dp.
 * Rejects NaN/Infinity and amounts with sub-poisha residue introduced by
 * float math (tolerance of half a poisha after rounding).
 */
export function assertMoneyAmount(amount: number, label: string): number {
  if (!Number.isFinite(amount)) {
    throw new Error(`${label} must be a finite number, got ${amount}`);
  }
  if (amount < 0) {
    throw new Error(`${label} must be non-negative, got ${amount}`);
  }
  const residue = Math.abs(amount * 100 - toPoisha(amount));
  if (residue > 0.01) {
    throw new Error(
      `${label} has more than 2 decimal places of precision: ${amount}`,
    );
  }
  return toPoisha(amount);
}

/**
 * Business-local calendar date (YYYY-MM-DD) for ledger entry dates and
 * period assignment. The server may run UTC; accounting dates follow the
 * business timezone (businesses.timezone, default Asia/Dhaka).
 */
export function businessLocalDate(
  at: Date,
  timezone: string,
): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(at);
  } catch {
    // Invalid stored timezone — fail safe to server-local date.
    return at.toISOString().slice(0, 10);
  }
}

function tzOffsetMs(utcMs: number, timezone: string): number {
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-US", {
        timeZone: timezone,
        hour12: false,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      })
        .formatToParts(new Date(utcMs))
        .map((p) => [p.type, p.value]),
    );
    const asUtc = Date.parse(
      `${parts.year}-${parts.month}-${parts.day}T${parts.hour === "24" ? "00" : parts.hour}:${parts.minute}:${parts.second}Z`,
    );
    // Intl formatted the local side only to the second. Compare like
    // precision so an inclusive .999 boundary stays on its original day.
    return asUtc - Math.floor(utcMs / 1000) * 1000;
  } catch {
    return 0; // invalid timezone — treat as UTC
  }
}

/**
 * The UTC wall-clock string ("YYYY-MM-DD HH:MM:SS[.mmm]") that the given
 * business-local wall time corresponds to. Reports compare timestamptz
 * columns against `${start}::timestamp` in a UTC session, so feeding the
 * UTC wall clock of the business-local boundary makes every date window
 * follow the business calendar instead of UTC.
 */
export function businessLocalToUtcWall(
  dateStr: string,
  timeStr: string,
  timezone: string,
): string {
  const guess = Date.parse(`${dateStr}T${timeStr}Z`);
  if (Number.isNaN(guess)) return `${dateStr} ${timeStr}`;
  const candidate = guess - tzOffsetMs(guess, timezone);
  // The UTC guess and the intended local time may straddle a DST change.
  // Keep the initial mapping for nonexistent local times in a spring gap.
  const corrected = guess - tzOffsetMs(candidate, timezone);
  const utc = corrected === candidate || corrected + tzOffsetMs(corrected, timezone) === guess
    ? corrected : candidate;
  return new Date(utc)
    .toISOString()
    .slice(0, timeStr.length === 8 ? 19 : 23)
    .replace("T", " ");
}

