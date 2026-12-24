import {
  officeJournal,
  type OfficeHistory,
  type OfficeWrite,
  type OfficeReceipt,
  type OfficePage,
  type OfficeSection,
  type OfficeMenu,
} from "@ezpos/pos-core";
import type { Database } from "./counts";

export function offices(
  db: Database,
  scope: string,
  uuid: () => string,
  call: <T>(body: unknown) => Promise<T>,
  rejected: (e: unknown) => boolean,
  blocked: () => boolean,
) {
  db.execSync(
    "CREATE TABLE IF NOT EXISTS office_history(scope TEXT PRIMARY KEY, body TEXT NOT NULL)",
  );
  db.runSync("INSERT OR IGNORE INTO office_history VALUES(?,'{}')", scope);
  let previous = "";
  const journal = officeJournal(
    () => {
      const row = db.getAllSync<{ body: string }>(
        "SELECT body FROM office_history WHERE scope=?",
        scope,
      )[0];
      if (!row) throw Error("Check register storage.");
      previous = row.body;
      return JSON.parse(previous) as OfficeHistory;
    },
    (state) => {
      const rows = db.getAllSync(
        "UPDATE office_history SET body=? WHERE scope=? AND body=? RETURNING scope",
        JSON.stringify(state),
        scope,
        previous,
      );
      if (rows.length !== 1) throw Error("Check the previous office action.");
    },
  );
  return {
    read: journal.read,
    clear: journal.clear,
    local: async () => journal.read(),
    menu: () => call<OfficeMenu>({ action: "menu" }),
    list: (
      section: OfficeSection,
      query: string,
      after: number,
      period: "today" | "yesterday",
    ) => call<OfficePage>({ action: "list", section, query, after, period }),
    async write(cmd: OfficeWrite) {
      if (blocked()) throw Error("Check the outstanding register action.");
      const body = { ...cmd, key: uuid() };
      journal.start(body);
      let reply: OfficeReceipt;
      try {
        reply = await call<OfficeReceipt>(body);
      } catch (e) {
        if (rejected(e)) journal.reject(body.key);
        throw e;
      }
      journal.resolve(reply, false);
      return reply;
    },
    async recover(key: string) {
      const pending = journal.read().pending;
      if (!pending || pending.key !== key)
        throw Error("No pending expense or order.");
      const reply = await call<OfficeReceipt>({
        action: "recover",
        key: pending.key,
      });
      journal.resolve(reply, true);
      return reply;
    },
  };
}
