// Wall time sets the business date. Monotonic elapsed time prevents an
// adjusted clock from silently extending the offline verification window.
const day = 24 * 60 * 60 * 1000;
const tolerance = 120_000;

export class VerificationWindow {
  private deadline = 0;
  private started = 0;
  private wall = 0;
  private blocked = true;

  reset(verified: number, expires: number, now = Date.now(), tick = performance.now()) {
    this.wall = now;
    this.started = tick;
    this.deadline = Math.min(verified + day, expires);
    this.blocked = !Number.isFinite(this.deadline) || verified > now + tolerance || now >= this.deadline;
  }

  active(now = Date.now(), tick = performance.now()) {
    const elapsed = tick - this.started;
    const expected = this.wall + elapsed;
    // Latch a discontinuity until another successful cloud verification.
    if (!(elapsed >= 0 && Math.abs(now - expected) <= tolerance &&
        Math.max(now, expected) < this.deadline)) this.blocked = true;
    return !this.blocked;
  }
}

export function checkCloudTime(sample: unknown, now = Date.now()) {
  // Older cloud versions omit the optional timestamp.
  if (sample === undefined) return;
  if (typeof sample !== "number" || !Number.isSafeInteger(sample) || Math.abs(now - sample) > tolerance)
    throw new Error("Store and cloud clocks disagree. Verify the system time before syncing.");
}

export function allocationDeadline(now: number, midnight: number, renewalEnd = Infinity) {
  return Math.min(now + 8 * 3600000, midnight, renewalEnd);
}
