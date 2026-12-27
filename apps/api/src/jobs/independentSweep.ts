// A slow provider must not block other deadlines or start a second copy of itself.
export function independentSweep(
  name: string,
  job: () => Promise<unknown>,
  report: (name: string, error: unknown) => void = (name, error) => {
    // Provider errors can carry URLs, SQL parameters or customer data.
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    console.error("Scheduled sweep failed", {
      name,
      code: typeof code === "string" && /^(?:[0-9]{2}[0-9A-Z]{3}|E(?:CONNRESET|CONNREFUSED|TIMEDOUT))$/.test(code)
        ? code : "unknown",
    });
  },
) {
  let running = false;
  return async () => {
    if (running) return;
    running = true;
    try {
      await job();
    } catch (error) {
      report(name, error);
    } finally {
      running = false;
    }
  };
}

type PendingSweep = {
  queuedAt: number;
  start: () => void;
  cancel: () => void;
};

/** Each registered task can have at most one pending or running occurrence.
 * Keep independent queues for deadlines and slow provider/maintenance work. */
export class SweepQueue {
  private readonly pending: PendingSweep[] = [];
  private readonly active = new Map<string, number>();

  constructor(private readonly limit: number) {
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError("Invalid sweep concurrency");
  }

  register(name: string, job: () => Promise<unknown>) {
    return independentSweep(name, () => new Promise<void>((resolve, reject) => {
      const queuedAt = performance.now();
      const start = async () => {
        const started = performance.now();
        this.active.set(name, started);
        try {
          await job();
          resolve();
        } catch (error) {
          reject(error);
        } finally {
          const waitMs = Math.round(started - queuedAt);
          const runMs = Math.round(performance.now() - started);
          if (runMs >= 30_000 || waitMs >= 30_000) {
            console.warn("scheduler.slow", { name, waitMs, runMs });
          }
          this.active.delete(name);
          this.pending.shift()?.start();
        }
      };
      if (this.active.size < this.limit) void start();
      else this.pending.push({ queuedAt, start, cancel: resolve });
    }));
  }

  cancelQueued() {
    for (const task of this.pending.splice(0)) task.cancel();
  }

  stats() {
    const now = performance.now();
    const age = (since?: number) => since === undefined ? 0 : Math.round(now - since);
    return {
      limit: this.limit,
      running: [...this.active.keys()],
      queued: this.pending.length,
      oldestRunMs: age(this.active.values().next().value),
      oldestWaitMs: age(this.pending[0]?.queuedAt),
    };
  }
}
