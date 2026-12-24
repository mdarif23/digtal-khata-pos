import { officeJournal, registerJournal, stockJournal, tradeJournal, usedBasket } from "@ezpos/pos-core";
import type { Journal } from "../../journal";

// Only these renderer lookups may use the register's bearer token.
const getRoutes = /^\/(products|product\/(select-options|variant-options)|variants|categories|brands|units|tax-rates|customers|pos-settings|receipt-settings|document-settings|speed-keys|registers(\/denominations)?|sessions\/current|sales\/delivery-zones|sync\/operations|hardware\/commands\/(\d+|request\/[a-f0-9-]+))$/;
const lookupPosts = new Set([
  "/auth/device/desk",
  "/auth/device/register/lookup",
  "/sales/quote",
  "/variants/batch-snapshots",
]);

export function isLookup(path: string, post: boolean, advanced: boolean) {
  if (post) return lookupPosts.has(path);
  return getRoutes.test(path) || (advanced && /^\/variant\/[1-9]\d*\/sell-units$/.test(path));
}

// Keep the original per-register query key. A failed cache write must reach
// the cashier before any cash is accepted.
export function cacheProducts(db: Pick<Journal, "cache">, scope: string, search: string, value: unknown) {
  db.cache(scope, "products" + search, { updatedAt: Date.now(), value });
}

// Every reader and writer is bound to the same authenticated register scope.
// Journal constructors are lazy, so feature flags only load the history they need.
export function journals(db: Journal, scope: string) {
  const operations = registerJournal(
    () => db.read(scope, "register-history") ?? {},
    state => db.cache(scope, "register-history", state),
  );
  const office = officeJournal(
    () => db.read(scope, "office-history") ?? {},
    state => db.cache(scope, "office-history", state),
  );
  const stock = stockJournal(
    () => db.read(scope, "stock-history") ?? {},
    state => db.cache(scope, "stock-history", state),
  );
  const trade = tradeJournal(
    () => db.read(scope, "trade-history") ?? {},
    state => {
      const previous = db.read(scope, "trade-history")?.pending;
      const consumed = !!previous && !!state.last && previous.key === state.last.key && usedBasket(state.last);
      db.saveTrade(scope, state, consumed);
    },
  );
  function ensureNoPendingTrade() {
    office.clear();
    stock.clear();
    trade.clear();
  }
  return { operations, office, stock, trade, ensureNoPendingTrade };
}
