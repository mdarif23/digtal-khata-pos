import {
  stockJournal,
  type StockHistory,
  type StockWrite,
  type StockReceipt,
  type StockRow,
  type StockSection,
  type StockMenu,
} from "@ezpos/pos-core";
import type { Database } from "./counts";

export function stocks(
  db: Database,
  scope: string,
  uuid: () => string,
  call: <T>(body: unknown) => Promise<T>,
  rejected: (e: unknown) => boolean,
  blocked: () => boolean,
) {
  db.execSync(
    "CREATE TABLE IF NOT EXISTS stock_history(scope TEXT PRIMARY KEY, body TEXT NOT NULL)",
  );
  db.runSync("INSERT OR IGNORE INTO stock_history VALUES(?,'{}')", scope);
  let previous = "";
  const journal = stockJournal(
    () => {
      const row = db.getAllSync<{ body: string }>(
        "SELECT body FROM stock_history WHERE scope=?",
        scope,
      )[0];
      if (!row) throw Error("Check register storage.");
      previous = row.body;
      return JSON.parse(previous) as StockHistory;
    },
    (state) => {
      const rows = db.getAllSync(
        "UPDATE stock_history SET body=? WHERE scope=? AND body=? RETURNING scope",
        JSON.stringify(state),
        scope,
        previous,
      );
      if (rows.length !== 1) throw Error("Check the previous stock action.");
    },
  );
  return {
    read: journal.read,
    clear: journal.clear,
    local: async () => journal.read(),
    menu: () => call<StockMenu>({ action: "menu" }),
    list: (section: StockSection, query: string, after: number) =>
      call<StockRow[]>({ action: "list", section, query, after }),
    async write(cmd: StockWrite) {
      if (blocked()) throw Error("Check the outstanding register action.");
      const body = { ...cmd, key: uuid() };
      journal.start(body);
      let reply: StockReceipt;
      try {
        reply = await call<StockReceipt>(body);
      } catch (e) {
        if (rejected(e)) journal.reject(body.key);
        throw e;
      }
      journal.resolve(reply, false);
      return reply;
    },
    async recover(key: string) {
      const pending = journal.read().pending;
      if (!pending || pending.key !== key) throw Error("No open stock.");
      const reply = await call<StockReceipt>({
        action: "recover",
        key: pending.key,
      });
      journal.resolve(reply, true);
      return reply;
    },
  };
}
