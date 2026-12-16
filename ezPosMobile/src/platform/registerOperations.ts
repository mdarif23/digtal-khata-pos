import {
  registerJournal,
  type RegisterHistory,
  type RegisterReceipt,
  type RegisterWrite,
  type RegisterStatus,
  type InvoiceDue,
} from "@ezpos/pos-core";
import type { Database } from "./counts";

export function registerOperations(
  db: Database,
  scope: string,
  uuid: () => string,
  request: <T>(body: unknown) => Promise<T>,
  rejected: (e: unknown) => boolean,
) {
  db.execSync(
    "CREATE TABLE IF NOT EXISTS register_history (scope TEXT PRIMARY KEY, body TEXT NOT NULL)",
  );
  db.runSync("INSERT OR IGNORE INTO register_history VALUES(?,'{}')", scope);
  let previous = "";
  const journal = registerJournal(
    () => {
      const row = db.getAllSync<{ body: string }>(
        "SELECT body FROM register_history WHERE scope=?",
        scope,
      )[0];
      if (!row) throw Error("Check register storage.");
      previous = row.body;
      return JSON.parse(previous) as RegisterHistory;
    },
    (state) => {
      const changed = db.getAllSync(
        "UPDATE register_history SET body=? WHERE scope=? AND body=? RETURNING scope",
        JSON.stringify(state),
        scope,
        previous,
      );
      if (changed.length !== 1)
        throw Error("Check the previous register operation.");
    },
  );
  function clear() {
    if (journal.read().pending)
      throw Error("Check the outstanding register action.");
  }
  return {
    read: journal.read,
    clear,
    status: () => request<RegisterStatus>({ action: "status" }),
    invoices: (query: string) =>
      request<InvoiceDue[]>({ action: "invoices", query }),
    async write(cmd: RegisterWrite) {
      const body = { ...cmd, key: uuid() };
      journal.start(body);
      let receipt: RegisterReceipt;
      try {
        receipt = await request<RegisterReceipt>(body);
      } catch (e) {
        if (rejected(e)) journal.reject(body.key);
        throw e;
      }
      journal.resolve(receipt, false);
      return receipt;
    },
    async recover() {
      const p = journal.read().pending;
      if (!p) throw Error("No pending register action.");
      const receipt = await request<RegisterReceipt>({
        action: "recover",
        key: p.key,
      });
      journal.resolve(receipt, true);
      return receipt;
    },
  };
}
