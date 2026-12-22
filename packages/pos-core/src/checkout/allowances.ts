import type { DeviceSnapshot } from "../access/installed.js";

interface Database {
  execSync(sql: string): void;
  runSync(sql: string, ...values: (string | number)[]): unknown;
  getAllSync<T>(sql: string, ...values: string[]): T[];
}
export type Basket = {
  key: string;
  pricingVersion?: 2;
  shiftId: number;
  items: { variantId: number; quantity: number }[];
};
export type Ticket = Basket & {
  scope: string;
  business: string;
  names: string[];
  expires: number;
  issued: number;
  verified: number;
  poisha: number;
  vat: number;
  prices: string;
  priceRef?: string;
  subtotal?: number;
  savings?: number;
  offers?: { name:string; amount:number }[];
};
export type Posted = {
  key: string;
  invoice: string;
  saleId: number;
  total: number;
  cash: number;
  change: number;
  at: number;
};
export type Slot = {
  key: string;
  state:
    | "request"
    | "ready"
    | "pending"
    | "ack"
    | "confirmed"
    | "returning"
    | "released";
  request: Basket;
  ticket?: Ticket;
  payment?: { priceRef?:string; total?:number; key: string; cash: number; at: number };
  receipt?: Posted;
};
type Stored = { body: string; state: Slot["state"] };
const invalid = () =>
  Error("Verify this allowance with the original register.");
export function ticketScope(s: DeviceSnapshot) {
  return JSON.stringify([
    s.destination,
    s.businessId,
    s.locationId,
    s.terminalId,
    s.userId,
    s.installationId,
  ]);
}
function validate(t: Ticket, request: Basket, identity: string) {
  if (
    !t ||
    t.pricingVersion !== request.pricingVersion ||
    t.scope !== identity ||
    t.key !== request.key ||
    t.shiftId !== request.shiftId ||
    !Number.isSafeInteger(t.poisha) ||
    t.poisha < 1 ||
    t.poisha > 200000 ||
    !Number.isSafeInteger(t.issued) ||
    !Number.isSafeInteger(t.expires) ||
    t.expires <= t.issued ||
    t.expires - t.issued > 14400000 ||
    !Number.isSafeInteger(t.verified) ||
    t.verified < t.issued ||
    !Array.isArray(t.items) ||
    !Array.isArray(t.names) ||
    !t.items.length ||
    t.items.length > 50 ||
    new Set(t.items.map((i) => i.variantId)).size !== t.items.length ||
    t.items.length !== request.items.length ||
    t.names.length !== t.items.length ||
    t.items.some(
      (i, n) =>
        !Number.isSafeInteger(i.variantId) ||
        i.variantId < 1 ||
        !Number.isSafeInteger(i.quantity) ||
        i.quantity < 1 ||
        i.quantity > 99999 ||
        i.variantId !== request.items[n]!.variantId ||
        i.quantity !== request.items[n]!.quantity,
    )
  )
    throw invalid();
  if (t.pricingVersion === 2) {
    const lines = priceLines(t);
    const subtotal = lines.reduce((sum, l) => sum + Math.round(l.quantity*l.price*100), 0);
    const savings = t.offers?.reduce((sum,o)=>sum+o.amount,0);
    const tax = Math.round(t.vat * 100);
    // Inclusive VAT can be partly or wholly inside the displayed prices.
    if (!t.priceRef || typeof t.priceRef !== "string" || !Number.isSafeInteger(subtotal) ||
        subtotal !== t.subtotal || !Array.isArray(t.offers) ||
        t.offers.some(o=>!o.name || !Number.isSafeInteger(o.amount) || o.amount<0) ||
        savings === undefined || t.savings !== savings || savings > subtotal ||
        !Number.isSafeInteger(tax) || tax < 0 || t.poisha < subtotal-savings ||
        t.poisha > subtotal-savings+tax) throw invalid();
  }
}

export function priceLines(t: Ticket) {
  const parsed: unknown = JSON.parse(t.prices);
  if (!Array.isArray(parsed) || parsed.length !== t.items.length) throw invalid();
  return t.items.map(({variantId,quantity},n) => {
    const line = parsed.find(l => Array.isArray(l) && l[0] === variantId);
    if (!line || line[1] !== quantity || !Number.isFinite(line[2]) || line[2]<0) throw invalid();
    return {variantId, quantity, name:t.names[n]!, price:line[2] as number};
  });
}

// Time advances from a server response plus elapsed time in this app process.
// Use the request start to err towards earlier expiry. A cold process can
// recover sales but cannot issue new ones until it verifies online again.
export function trustedClock(wall = Date.now, mono = () => (globalThis as unknown as { performance: { now(): number } }).performance.now()) {
  let origin = 0,
    elapsed = 0,
    base = 0,
    high = 0,
    last = 0,
    valid = false,
    limit = 0;
  return {
    reset() {
      valid = false;
    },
    anchor(start: number, server: number, deadline: number) {
      base = wall();
      elapsed = mono();
      high = base;
      last = elapsed;
      origin = server + Math.ceil(elapsed - start);
      limit = deadline;
      valid =
        [base, elapsed, start, server, origin, deadline].every(
          Number.isFinite,
        ) &&
        start >= 0 &&
        start <= elapsed &&
        server > 0 &&
        deadline > origin;
    },
    now() {
      const w = wall(),
        m = mono();
      const observed = origin + Math.ceil(Math.max(w - base, m - elapsed));
      if (
        !valid ||
        !Number.isSafeInteger(observed) ||
        !Number.isFinite(w) ||
        !Number.isFinite(m) ||
        w < high ||
        m < last ||
        Math.abs(w - base - (m - elapsed)) > 2500 ||
        observed >= limit
      ) {
        valid = false;
        throw Error("Reconnect to verify time and access.");
      }
      high = w;
      last = m;
      return observed;
    },
  };
}

export function allowances(db: Database, scope: string, identity: string) {
  db.execSync(`PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS android_slots (
      op TEXT PRIMARY KEY,scope TEXT NOT NULL,state TEXT NOT NULL,body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS android_sales (
      op TEXT PRIMARY KEY,scope TEXT NOT NULL,body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS android_budget (
      op TEXT PRIMARY KEY,remaining INTEGER NOT NULL CHECK(remaining>=0),units TEXT NOT NULL);`);
  function atomic(work: () => void) {
    db.execSync("BEGIN IMMEDIATE");
    try {
      work();
      db.execSync("COMMIT");
    } catch (e) {
      try {
        db.execSync("ROLLBACK");
      } catch {}
      throw e;
    }
  }
  function decode(r: Stored): Slot {
    const slot = JSON.parse(r.body) as Slot;
    if (slot.state !== r.state) throw invalid();
    return slot;
  }
  function list() {
    return db
      .getAllSync<Stored>(
        `SELECT a.state,a.body FROM android_slots a LEFT JOIN android_sales s ON s.op=a.op AND s.scope=a.scope WHERE a.scope=? AND a.state!='released' ORDER BY s.rowid IS NULL, s.rowid, a.rowid`,
        scope,
      )
      .map(decode);
  }
  function get(key: string, state: Slot["state"]) {
    const [r] = db.getAllSync<Stored>(
      "SELECT state,body FROM android_slots WHERE scope=? AND op=? AND state=?",
      scope,
      key,
      state,
    );
    if (!r) throw invalid();
    const slot = decode(r);
    if (slot.key !== key) throw invalid();
    return slot;
  }
  function set(row: Slot) {
    db.runSync(
      "UPDATE android_slots SET state=?,body=? WHERE op=? AND scope=?",
      row.state,
      JSON.stringify(row),
      row.key,
      scope,
    );
  }
  function begin(request: Basket) {
    const slot: Slot = { key: request.key, state: "request", request };
    db.runSync(
      "INSERT INTO android_slots(op,scope,state,body) VALUES(?,?,?,?)",
      slot.key,
      scope,
      slot.state,
      JSON.stringify(slot),
    );
  }
  function accept(ticket: Ticket) {
    atomic(() => {
      const slot = get(ticket.key, "request");
      validate(ticket, slot.request, identity);
      const used = list().reduce(
        (sum, r) =>
          sum + (r.state !== "confirmed" ? (r.ticket?.poisha ?? 0) : 0),
        0,
      );
      if (used + ticket.poisha > 1000000) throw invalid();
      db.runSync(
        "INSERT INTO android_budget VALUES(?,?,?)",
        ticket.key,
        ticket.poisha,
        JSON.stringify(slot.request.items),
      );
      set({ ...slot, ticket, state: "ready" });
    });
  }
  function sell(key: string, cash: number, time: () => number) {
    atomic(() => {
      const row = get(key, "ready"),
        ticket = row.ticket!;
      validate(ticket, row.request, identity);
      const at = time();
      if (
        !Number.isSafeInteger(at) ||
        at < ticket.issued ||
        at >= ticket.expires ||
        !Number.isSafeInteger(cash) ||
        cash < ticket.poisha ||
        cash > 9999999999
      )
        throw invalid();
      const [debit] = db.getAllSync<{ op: string }>(
        "UPDATE android_budget SET remaining=0,units='[]' WHERE op=? AND remaining=CAST(? AS INTEGER) AND units=? RETURNING op",
        key,
        String(ticket.poisha),
        JSON.stringify(row.request.items),
      );
      if (!debit) throw invalid();
      const payment = { key, cash, at, ...(ticket.priceRef ?
        {priceRef: ticket.priceRef, total: ticket.poisha} : {}) };
      db.runSync(
        "INSERT INTO android_sales VALUES(?,?,?)",
        key,
        scope,
        JSON.stringify({ payment, ticket }),
      );
      set({ ...row, payment, state: "pending" });
    });
  }
  function posted(receipt: Posted) {
    atomic(() => {
      const row = get(receipt.key, "pending"),
        p = row.payment!;
      if (
        typeof receipt.invoice !== "string" ||
        !receipt.invoice.trim() ||
        !Number.isSafeInteger(receipt.saleId) ||
        receipt.saleId <= 0 ||
        receipt.total !== row.ticket!.poisha ||
        receipt.at !== p.at ||
        receipt.cash !== p.cash ||
        receipt.change !== p.cash - receipt.total
      )
        throw invalid();
      set({ ...row, state: "ack", receipt });
    });
  }
  function surrender(key: string) {
    atomic(() => {
      const row = get(key, "ready");
      set({ ...row, state: "returning" });
    });
  }
  function finish(reply: {
    key: string;
    state: string;
    saleId: number | null;
  }) {
    atomic(() => {
      const row = get(reply.key, reply.saleId === null ? "returning" : "ack");
      const state = row.state === "ack" ? "confirmed" : "released";
      if (
        reply.state !== state ||
        reply.saleId !== (row.receipt?.saleId ?? null)
      )
        throw invalid();
      set({ ...row, state });
      db.runSync("DELETE FROM android_budget WHERE op=?", row.key);
    });
  }
  function rejectRequest(key: string) {
    atomic(() => {
      const row = get(key, "request");
      set({ ...row, state: "released" });
    });
  }
  return {
    list,
    begin,
    accept,
    sell,
    posted,
    surrender,
    finish,
    rejectRequest,
  };
}

export async function reconcile(
  ledger: ReturnType<typeof allowances>,
  recover: (request: Basket) => Promise<void>,
  call: <T>(path: string, body: unknown) => Promise<T>,
  isRejection: (error: unknown) => boolean,
) {
  let failure: unknown;
  for (const slot of ledger.list()) {
    if (slot.state === "confirmed" || slot.state === "ready") continue;
    try {
      if (slot.state === "request") {
        await recover(slot.request);
        continue;
      }
      let receipt = slot.receipt;
      if (slot.state === "pending") {
        receipt = await call<Posted>("upload", slot.payment);
        if (receipt.key !== slot.key) throw Error("Receipt identity changed.");
        ledger.posted(receipt);
      }
      const reply = await call<{
        key: string;
        state: string;
        saleId: number | null;
      }>("resolve", {
        key: slot.key,
        saleId: receipt?.saleId ?? null,
      });
      if (reply.key !== slot.key) throw Error("Check the original payment.");
      ledger.finish(reply);
    } catch (error) {
      if (!isRejection(error)) throw error;
      failure = error;
    }
  }
  if (failure) throw failure;
}
