import type { Database } from "./counts";

const day = 86_400_000;

export class RateLimited extends Error {
  readonly delay: number;

  constructor(header: string | null, date: string | null, now = Date.now()) {
    super("Server busy. Please wait before retrying.");
    const value = header?.trim() ?? "";
    const serverTime = Date.parse(date ?? "");
    const delay = /^\d+$/.test(value)
      ? Number(value) * 1000
      : /^[A-Za-z]+[, ]/.test(value)
        ? Date.parse(value) - (Number.isFinite(serverTime) ? serverTime : now)
        : 0;
    this.delay = delay > 0 ? Math.min(day, delay) : 60_000;
  }
}

// The register's cash scope includes the assigned server and terminal.
// Keep this clock separate from the trusted clock used to authorize sales.
export function syncThrottle(db: Database, scope: string, now = Date.now) {
  db.execSync(
    "CREATE TABLE IF NOT EXISTS android_sync_retry (scope TEXT PRIMARY KEY, deadline INTEGER NOT NULL)",
  );
  let resumeAt = 0;
  return async function attempt<T>(work: () => Promise<T>): Promise<T> {
    const stored = db.getAllSync<{ deadline: number }>(
      "SELECT deadline FROM android_sync_retry WHERE scope = ?", scope,
    )[0]?.deadline ?? 0;
    resumeAt = Math.max(resumeAt, stored);
    const remaining = resumeAt - now();
    if (remaining > 0)
      throw Error(`Server busy. Sync paused for ${Math.ceil(remaining / 1000)}s.`);
    try {
      return await work();
    } catch (error) {
      if (error instanceof RateLimited) {
        resumeAt = Math.max(resumeAt, now() + error.delay);
        db.runSync(
          "INSERT INTO android_sync_retry(scope, deadline) VALUES (?, ?) ON CONFLICT(scope) DO UPDATE SET deadline = MAX(deadline, excluded.deadline)",
          scope, resumeAt,
        );
      }
      throw error;
    }
  };
}
