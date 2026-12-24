import type { Database } from "./counts";
import type { Row } from "./cash";

export type Draft = { savedAt: number; rows: Row[] };

// Discard everything except unadjusted walk-in lines in base units. Never
// persist people, payment proofs, loyalty, prices, discounts, delivery or lots.
export function plainRows(rows: Row[]): Row[] | null {
  if (!Array.isArray(rows) || !rows.length || rows.length > 100) return null;
  const seen = new Set<number>();
  const clean: Row[] = [];
  for (const r of rows) {
    if (!r || !Number.isSafeInteger(r.variantId) || r.variantId <= 0 ||
        seen.has(r.variantId) || typeof r.name !== "string" || !r.name.trim() ||
        r.name.length > 600 || r.unit?.id !== null || r.unit.factor !== 1 ||
        typeof r.unit.label !== "string" || !r.unit.label.trim() || r.unit.label.length > 80 ||
        (r.soldByWeight !== undefined && typeof r.soldByWeight !== "boolean") ||
        !Number.isFinite(r.quantity) || r.quantity <= 0 || r.quantity > 99999 ||
        (r.soldByWeight ? Math.round(r.quantity*1000)/1000 !== r.quantity : !Number.isInteger(r.quantity)) ||
        r.batchId != null || r.batchScan || r.batch || r.serialNumbers ||
        r.priceOverride || r.discount) return null;
    seen.add(r.variantId);
    clean.push({
      variantId: r.variantId, name: r.name, quantity: r.quantity,
      unit: { id: null, factor: 1, label: r.unit.label },
      ...(r.soldByWeight && {soldByWeight: true}),
    });
  }
  return clean;
}

// Install after the existing journals. Their original record shapes and keys
// remain untouched. A previous reader can still freeze a payment after rollback:
// the trigger retires this draft in the same SQLite statement or neither commits.
export function basketDraft(db: Database, scope: string) {
  db.execSync(`CREATE TABLE IF NOT EXISTS mobile_draft_v1(
      scope TEXT PRIMARY KEY, shift INTEGER NOT NULL, saved INTEGER NOT NULL, body TEXT NOT NULL);
    CREATE TRIGGER IF NOT EXISTS retire_draft_cash_v1 AFTER INSERT ON mobile_cash
      BEGIN DELETE FROM mobile_draft_v1 WHERE scope=NEW.scope; END;
    CREATE TRIGGER IF NOT EXISTS retire_draft_trade_v1 AFTER UPDATE ON trade_history
      BEGIN DELETE FROM mobile_draft_v1 WHERE scope=NEW.scope; END;
    CREATE TRIGGER IF NOT EXISTS retire_draft_reserve_v1 AFTER INSERT ON android_slots
      BEGIN DELETE FROM mobile_draft_v1 WHERE scope=NEW.scope; END;
    CREATE TRIGGER IF NOT EXISTS retire_draft_counter_v1 AFTER UPDATE ON android_counter
      BEGIN DELETE FROM mobile_draft_v1 WHERE scope=NEW.scope; END;`);
  function clear() {
    db.runSync("DELETE FROM mobile_draft_v1 WHERE scope=?", scope);
  }
  return {
    clear,
    save(shift: number, input: Row[], ordinary: boolean, closeWindow?: string) {
      if (!Number.isSafeInteger(shift) || shift < 1) throw Error("Check the active shift.");
      const rows = ordinary && plainRows(input);
      if (!rows) {
        clear();
        return false;
      }
      db.runSync(
        "INSERT INTO mobile_draft_v1(scope,shift,saved,body) VALUES(?,?,?,?) " +
        "ON CONFLICT(scope) DO UPDATE SET shift=excluded.shift,saved=excluded.saved,body=excluded.body",
        scope, shift, Date.now(), JSON.stringify({ rows, closeWindow }),
      );
      return true;
    },
    load(shift: number, closeWindow?: string): Draft | null {
      if (!Number.isSafeInteger(shift) || shift < 1) throw Error("Check the active shift.");
      const [record] = db.getAllSync<{ saved: number; body: string }>(
        "SELECT saved,body FROM mobile_draft_v1 WHERE scope=? AND shift=?", scope, String(shift),
      );
      if (!record) return null;
      let rows;
      try {
        const parsed = JSON.parse(record.body);
        // Old drafts lacking a window cannot identify a reopened shift.
        // Preserve their bytes, but never restore across a generation change.
        if (parsed?.closeWindow !== closeWindow) return null;
        rows = plainRows(Array.isArray(parsed) ? parsed : parsed.rows);
      } catch { rows = null; }
      if (!rows || !Number.isSafeInteger(record.saved) || record.saved <= 0)
        throw Error("Check the saved draft on this register. Do not clear app data.");
      return { rows, savedAt: record.saved };
    },
  };
}
