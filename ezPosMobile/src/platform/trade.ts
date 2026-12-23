import {
  isExchangePreview,
  isPricingPreview,
  type PricingCommand,
  tradeJournal,
  type ExchangePreviewCommand,
  type TradeHistory,
  type TradeWrite,
  type TradeReceipt,
  type Original,
  type TradeRights,
} from "@ezpos/pos-core";
import type { Database } from "./counts";

export function trades(
  db: Database,
  scope: string,
  uuid: () => string,
  call: <T>(body: unknown) => Promise<T>,
  rejected: (e: unknown) => boolean,
  blocked: () => boolean,
) {
  db.execSync(
    "CREATE TABLE IF NOT EXISTS trade_history(scope TEXT PRIMARY KEY, body TEXT NOT NULL)",
  );
  db.runSync("INSERT OR IGNORE INTO trade_history VALUES(?,'{}')", scope);
  let previous = "";
  const journal = tradeJournal(
    () => {
      const row = db.getAllSync<{ body: string }>(
        "SELECT body FROM trade_history WHERE scope=?",
        scope,
      )[0];
      if (!row) throw Error("Check register storage.");
      previous = row.body;
      return JSON.parse(previous) as TradeHistory;
    },
    (state) => {
      const rows = db.getAllSync(
        "UPDATE trade_history SET body=? WHERE scope=? AND body=? RETURNING scope",
        JSON.stringify(state),
        scope,
        previous,
      );
      if (rows.length !== 1) throw Error("Check the previous sale.");
    },
  );
  return {
    read: journal.read,
    clear: journal.clear,
    rights: () => call<TradeRights>({ action: "status" }),
    lookup: (invoice: string) => call<Original>({ action: "lookup", invoice }),
    async pricing(command: PricingCommand) {
      if (blocked()) throw Error("Check the outstanding register action.");
      journal.clear();
      const result = await call<unknown>(command);
      if (!isPricingPreview(result)) throw Error("Review current prices again.");
      return result;
    },
    async preview(command: ExchangePreviewCommand, replacementTotal: number) {
      if (blocked()) throw Error("Check the outstanding register action.");
      journal.clear();
      const result = await call<unknown>(command);
      if (!isExchangePreview(result, replacementTotal))
        throw Error("Review the replacement basket and check the difference again.");
      return result;
    },
    async write(cmd: TradeWrite) {
      if (blocked()) throw Error("Check the outstanding register action.");
      const body = { ...cmd, key: uuid() };
      journal.start(body);
      let reply: TradeReceipt;
      try {
        reply = await call<TradeReceipt>(body);
      } catch (e) {
        if (rejected(e)) journal.reject(body.key);
        throw e;
      }
      journal.resolve(reply, false);
      return reply;
    },
    async recover() {
      const pending = journal.read().pending;
      if (!pending) throw Error("No open trade.");
      const reply = await call<TradeReceipt>({
        action: "recover",
        key: pending.key,
        ...(pending.action === "tenders" && {tenders: true}),
        ...(pending.commission && {commission:true}),
      });
      journal.resolve(reply, true);
      return reply;
    },
  };
}
