import { updateDecision, type LabNotice } from "@ezpos/pos-core";

// Observe the existing session lookup. Never send an extra request on cashier activity.
export class WindowsNotice {
  private generation = 0;
  private closedAt = 0;
  private hiddenUntil = 0;

  constructor(
    readonly offer: LabNotice,
    private readonly id: string,
    private readonly version: string,
    private readonly cpus: number,
  ) {}

  invalidate() {
    this.closedAt = 0;
    return ++this.generation;
  }

  async observe(generation: number, response: Response) {
    try {
      if (!response.ok) return;
      const result = await response.clone().json();
      if (generation === this.generation && result?.success === true && result.data === null)
        this.closedAt = Date.now();
    } catch { /* Unknown session state defers the notice. */ }
  }

  later() { this.hiddenUntil = Date.now() + 3600000; }

  label(available: boolean, journalClear: () => boolean) {
    const now = Date.now();
    if (now < this.hiddenUntil) return null;
    const status = updateDecision(this.offer, {
      platform: "windows-x64", id: this.id, cpus: this.cpus,
      build: Number(/^0\.9\.1-d01\.([1-9]\d*)$/.exec(this.version)?.[1]),
      idle: available && this.closedAt > 0 && now >= this.closedAt && now - this.closedAt < 60000,
    }, journalClear, now);
    if (status === "experimental") return "One CPU · experimental";
    if (status === "deferred") return "Lab update deferred";
    return status === "review" ? "Review lab build " + this.offer.target : null;
  }
}
