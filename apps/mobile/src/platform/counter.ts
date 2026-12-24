import type { Database } from "./counts";
import type { Row } from "./cash";
type Hold = {
  action: "hold";
  id: string;
  items: {
    variantId: number;
    quantity: number;
    uomConversionId: number | null;
  }[];
};
type Scan = { action: "scan"; id: string; event: string; barcode: string };
type Link = { id: string; terminal: number };
type State = {
  link?: Link;
  pending?: Hold | Scan;
  last?: string;
  held?: string;
};
type Reply = {
  id: string;
  terminal?: number;
  accepted?: boolean;
  disconnected?: boolean;
  event?: string;
  quantity?: number;
  label?: string;
};
const verify = () => Error("Check the original basket before continuing.");
// One in-flight operation per installation, user, destination and register.
// A QR secret is used only in memory. Pending operations contain no payment data.
export function phoneCounter(
  db: Database,
  scope: string,
  uuid: () => string,
  post: (request: unknown) => Promise<Reply>,
  rejected: (e: unknown) => boolean,
) {
  db.execSync(
    "CREATE TABLE IF NOT EXISTS android_counter (scope TEXT PRIMARY KEY,body TEXT NOT NULL)",
  );
  db.runSync("INSERT OR IGNORE INTO android_counter VALUES(?,'{}')", scope);
  function read(): State {
    return JSON.parse(
      db.getAllSync<{ body: string }>(
        "SELECT body FROM android_counter WHERE scope=?",
        scope,
      )[0]!.body,
    );
  }
  function save(old: State, next: State) {
    const changed = db.getAllSync(
      "UPDATE android_counter SET body=? WHERE scope=? AND body=? RETURNING scope",
      JSON.stringify(next),
      scope,
      JSON.stringify(old),
    );
    if (!changed.length) throw verify();
  }
  async function retry() {
    const s = read(),
      op = s.pending;
    if (!op) throw verify();
    let reply: Reply;
    try {
      reply = await post(op);
    } catch (e) {
      if (rejected(e)) save(s, { link: s.link });
      throw e;
    }
    if (reply.id !== op.id) throw verify();
    if (op.action === "hold") {
      if (reply.accepted !== true) throw verify();
      save(s, { held: op.id });
    } else {
      if (
        op.id !== s.link?.id ||
        reply.event !== op.event ||
        !reply.label ||
        !Number.isSafeInteger(reply.quantity) ||
        reply.quantity! < 1
      )
        throw verify();
      save(s, { link: s.link, last: reply.label + " × " + reply.quantity });
    }
  }
  return {
    read,
    retry,
    async hold(rows: Row[]) {
      const s = read();
      if (s.pending || s.link || !rows.length) throw verify();
      const items = rows.map((i) => ({
        variantId: i.variantId,
        quantity: i.quantity,
        uomConversionId: i.unit.id,
      }));
      save(s, { pending: { action: "hold", id: uuid(), items } });
      await retry();
    },
    async pair(code: string) {
      const s = read();
      if (s.link || s.pending || !/^ezpos-scan-v1:[a-f0-9]{48}$/.test(code))
        throw Error("Scan the QR on the receiving counter.");
      const r = await post({ action: "pair", code });
      if (!r.id || !Number.isSafeInteger(r.terminal) || r.terminal! <= 0)
        throw verify();
      save(s, { link: { id: r.id, terminal: r.terminal! } });
    },
    async scan(raw: string) {
      const s = read(),
        barcode = raw.trim();
      if (!s.link || s.pending || !barcode || barcode.length > 120)
        throw verify();
      save(s, {
        link: s.link,
        pending: { action: "scan", id: s.link.id, event: uuid(), barcode },
      });
      await retry();
    },
    async disconnect() {
      const s = read();
      if (s.pending || !s.link) throw verify();
      const reply = await post({ action: "disconnect", id: s.link.id });
      if (reply.id !== s.link.id || !reply.disconnected) throw verify();
      save(s, {});
    },
  };
}
