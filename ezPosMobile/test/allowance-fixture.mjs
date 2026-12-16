import { DatabaseSync } from "node:sqlite";
import { allowances } from "../src/platform/allowances.ts";
export const basket = {
  key: "slot",
  shiftId: 2,
  items: [{ variantId: 1, quantity: 1 }],
};
export const ticket = {
  ...basket,
  scope: "register",
  issued: 1000,
  verified: 1000,
  expires: 2000,
  poisha: 5000,
  vat: 0,
  names: ["Tea"],
  business: "B",
  prices: "[]",
};
export const receipt = {
  key: "slot",
  at: 1100,
  invoice: "R-1",
  saleId: 1,
  total: 5000,
  cash: 6000,
  change: 1000,
};
export function open(path = ":memory:", stage = "") {
  const db = new DatabaseSync(path);
  const sqlite = {
    execSync: (q) => db.exec(q),
    runSync: (q, ...args) => {
      const result = db.prepare(q).run(...args);
      if (stage === "insert" && q.startsWith("INSERT INTO android_sales"))
        process.exit(42);
      return result;
    },
    getAllSync: (q, ...args) => {
      const result = db.prepare(q).all(...args);
      if (stage === "debit" && q.startsWith("UPDATE android_budget"))
        process.exit(42);
      return result;
    },
  };
  const ledger = (scope = "a", identity = "register") =>
    allowances(sqlite, scope, identity);
  return {
    db,
    sqlite,
    ledger,
    remaining: () =>
      db.prepare("SELECT remaining FROM android_budget WHERE op='slot'").get()
        ?.remaining ?? 0,
  };
}
export function grant(l, key = "slot", poisha = 5000) {
  l.begin({ ...basket, key });
  l.accept({ ...ticket, key, poisha });
}
