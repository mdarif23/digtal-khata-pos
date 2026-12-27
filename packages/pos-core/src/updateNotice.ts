export type LabNotice = {
  platform: "windows-x64" | "android-arm64";
  id: string;
  current: number;
  target: number;
  issued: number;
  expires: number;
  distribution: "hold";
};

type Local = { getAllSync<T>(sql: string): T[] };
type Platform = LabNotice["platform"];
type Decision = "experimental" | "deferred" | "review";

// Check every scope. Project one bit, never names, tickets or amounts.
const historyPending = `json_type(body) IS NOT 'object'
  OR coalesce(json_type(body,'$.pending'),'null') != 'null'`;
const windows = [
  "SELECT 1 FROM operations WHERE state IS NULL OR state NOT IN ('applied','rejected')",
  "SELECT 1 FROM grants WHERE remaining > 0",
  `SELECT 1 FROM cache WHERE name='cart' AND
    (json_type(body,'$.cart') IS NOT 'array' OR json_array_length(body,'$.cart')>0
      OR json_type(body,'$.checkoutIdempotencyKey') IS NOT 'null')`,
  `SELECT 1 FROM cache WHERE name IN ('register-history','trade-history','stock-history','office-history')
    AND (${historyPending})`,
];
const android = [
  "SELECT 1 FROM mobile_cash WHERE pending IS NOT 0",
  "SELECT 1 FROM mobile_draft_v1",
  ...["register_history","stock_history","trade_history","office_history"].map(
    table => `SELECT 1 FROM ${table} WHERE ${historyPending}`),
  `SELECT 1 FROM android_counter WHERE ${historyPending} OR json_extract(body,'$.link') IS NOT NULL
    OR json_extract(body,'$.held') IS NOT NULL`,
];
const allowances = [
  `SELECT 1 FROM android_slots WHERE state NOT IN ('released','confirmed')
    OR state IS NULL OR json_extract(body,'$.state') IS NOT state`,
  `SELECT 1 FROM android_sales s WHERE NOT EXISTS
    (SELECT 1 FROM android_slots a WHERE a.scope=s.scope AND a.op=s.op AND a.state='confirmed')`,
];

export function updateJournalClear(db: Local, platform: Platform): boolean {
  try {
    const desktop = platform === "windows-x64";
    const [schema] = db.getAllSync<{ user_version: number }>("PRAGMA user_version");
    if (schema?.user_version !== (desktop ? 1 : 0)) return false;
    const tables = db.getAllSync<{ name: string }>(
      "SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('android_slots','android_sales','android_budget','draft_counts')",
    ).map(row => row.name);
    const checks = desktop ? [...windows] : [...android];
    // Windows creates allowance tables lazily. A partial schema needs recovery.
    if (!desktop || tables.some(name => name.startsWith("android_"))) {
      if (!tables.includes("android_budget")) return false;
      checks.push(...allowances);
    }
    if (tables.includes("draft_counts")) checks.push("SELECT 1 FROM draft_counts");
    const [row] = db.getAllSync<{ blocked: number }>(
      "SELECT " + checks.map(sql => "EXISTS(" + sql + ")").join(" OR ") + " AS blocked",
    );
    return row?.blocked === 0;
  } catch {
    return false;
  }
}

export function updateDecision(
  notice: LabNotice,
  local: { platform: Platform; id: string; build: number; cpus?: number; idle: boolean },
  journalClear: () => boolean,
  now = Date.now(),
): Decision | null {
  if (notice.distribution !== "hold" || notice.platform !== local.platform || notice.id !== local.id ||
      notice.id !== (local.platform === "windows-x64" ? "com.ezpos.pilot.d01" : "com.ezpos.mobile.pilot.d01") ||
      !Number.isSafeInteger(local.build) || local.build < 1 || notice.current !== local.build ||
      !Number.isSafeInteger(notice.target) || notice.target <= local.build ||
      ![now, notice.issued, notice.expires].every(Number.isSafeInteger) ||
      now < notice.issued || now >= notice.expires || notice.expires - notice.issued > 86400000) return null;
  if (local.platform === "windows-x64") {
    if (local.cpus === 1) return "experimental";
    if (!Number.isSafeInteger(local.cpus) || !local.cpus || local.cpus < 2) return null;
  }
  return local.idle === true && journalClear() === true ? "review" : "deferred";
}
