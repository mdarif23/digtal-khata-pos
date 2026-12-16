import assert from "node:assert/strict";
import test from "node:test";
import { violations } from "./boundaries.mjs";

test("shared code only imports portable modules", () => {
  const file = "packages/pos-core/src/checkout/cart.ts";
  for (const specifier of ["react", "electron", "react-native", "drizzle-orm", "@/features/pos", "../../../../pos/src/App"]) {
    assert.equal(violations(file, `export * from "${specifier}"`).length, 1);
  }
  assert.deepEqual(violations(file, 'import { money } from "./pricing.js"'), []);
});

test("features use public entry points, including dynamic and type-only imports", () => {
  const file = "pos/src/features/orders/view.ts";
  assert.equal(violations(file, 'import("@/features/pos/pages/PosPage")').length, 1);
  assert.equal(violations(file, 'import type { Cart } from "../pos/stores/cart"').length, 1);
  assert.equal(violations(file, 'export * from "@ezpos/contracts/src/checkout/v1"').length, 1);
  assert.deepEqual(violations(file, 'import { checkoutRoute } from "@/features/pos"'), []);
});
