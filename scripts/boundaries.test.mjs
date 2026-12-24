import assert from "node:assert/strict";
import test from "node:test";
import { compareEdges, imports, review, violations } from "./boundaries.mjs";

test("shared code only imports portable modules", () => {
  const file = "packages/pos-core/src/checkout/cart.ts";
  for (const specifier of ["react", "electron", "react-native", "drizzle-orm", "@/features/pos", "../../../../apps/web-pos/src/App"]) {
    assert.equal(violations(file, `export * from "${specifier}"`).length, 1);
  }
  assert.deepEqual(violations(file, 'import { money } from "./pricing.js"'), []);
});

test("features use public entry points, including dynamic and type-only imports", () => {
  const file = "apps/web-pos/src/features/orders/view.ts";
  assert.equal(violations(file, 'import("@/features/pos/pages/PosPage")').length, 1);
  assert.equal(violations(file, 'import type { Cart } from "../pos/stores/cart"').length, 1);
  assert.equal(violations(file, 'export * from "@ezpos/contracts/src/checkout/v1"').length, 1);
  assert.deepEqual(violations(file, 'import { checkoutRoute } from "@/features/pos"'), []);
});

test("public package imports and lazy routes pass, including feature index aliases", () => {
  const file = "apps/web-pos/src/features/orders/view.ts";
  const source = [
    'import type { Checkout } from "@ezpos/contracts";',
    'import { checkout } from "@ezpos/pos-core";',
    'const route = () => import("@/features/pos");',
    'export * from "../reports/index.js";',
    'export * from "./private";',
  ].join("\n");
  assert.deepEqual(violations(file, source), []);
  assert.equal(violations(file, 'require("src/features/pos/stores/cart")').length, 1);
});

test("Vite root URLs obey the same feature boundaries as the @ alias", () => {
  const file = "apps/web-pos/src/features/orders/view.ts";
  assert.deepEqual(violations(file, 'import("/src/features/pos/stores/cart.ts?raw")'),
    [file + " -> apps/web-pos/src/features/pos/stores/cart"]);
  assert.deepEqual(violations(file, 'import("/src/features/pos/index.ts")'), []);
});

test("feature APIs are flat, named and point to a real module", () => {
  const file = "apps/web-pos/src/features/orders/page.tsx";
  const api = "apps/web-pos/src/features/products/public/catalog-lookup.ts";
  const consumer = [file, 'const lookup = () => import("@/features/products/public/catalog-lookup.js");'];
  const provider = [api, 'export { findVariant } from "../catalog";'];
  assert.deepEqual(review([consumer, provider], {checkEntries: true}).forbidden, []);
  assert.equal(review([consumer], {checkEntries: true}).forbidden.length, 1);
  assert.deepEqual(violations(file, 'import type { Item } from "../products/public/catalog-lookup"'), []);
  for (const target of ["public", "public/catalog/internal", "public/catalog.test", "public/../hooks/catalog"]) {
    assert.equal(violations(file, `import "@/features/products/${target}"`).length, 1);
  }
  for (const source of ['export * from "../hooks"', 'export * as api from "../hooks"']) {
    assert.equal(violations(api, source).length, 1);
  }
});

test("mocked modules respect the same cross-feature boundaries", () => {
  const file = "apps/web-pos/src/features/orders/retry.test.ts";
  for (const call of ["mock", "doMock", "unmock", "doUnmock", "importActual", "importMock"]) {
    assert.deepEqual(violations(file, `vi.${call}("@/features/pos/offline/db.js")`),
      [file + " -> apps/web-pos/src/features/pos/offline/db"]);
    assert.deepEqual(violations(file, `vi.${call}("@/features/pos/public/backup")`), []);
  }
});

test("workspace links and Windows root casing cannot hide application or package sources", () => {
  const file = "apps/web-pos/src/features/orders/view.ts";
  for (const specifier of [
    "../../../../../node_modules/ezposbackend/src/server.ts",
    "../../../../../APPS/API/src/server.ts",
    "../../../../../node_modules/@ezpos/pos-core/src/register.ts",
    "../../../../../Packages/contracts/src/index.ts",
  ]) {
    assert.deepEqual(violations(file, `import "${specifier}"`), [file + " -> " + specifier]);
  }
  const mobile = "apps/mobile/src/cart.ts";
  const target = "../node_modules/@ezpos/pos-core/src/register.ts";
  assert.deepEqual(review([[mobile, `import "${target}"`]]).native, [mobile + " -> " + target]);
  assert.deepEqual(violations(mobile, 'import "@ezpos/pos-core"; import "expo-sqlite"'), []);
});

test("private package paths are checked in desktop main/preload and both mobile trees", () => {
  const result = review([
    ["apps/desktop/src/main/index.ts", 'require("../../../../packages/pos-core/src/trade.js")'],
    ["apps/desktop/src/preload/index.ts", 'export * from "@ezpos/contracts/src/checkout/v1"'],
    ["apps/mobile/app/index.tsx", 'import("@ezpos/pos-core/src/trade")'],
    ["apps/mobile/src/cart.ts", 'type Cart = import("../../../packages/pos-core/src/cart").Cart'],
    ["apps/mobile/index.ts", 'import "@ezpos/contracts"'],
    ["apps/api/src/index.ts", 'import "@ezpos/contracts/dist/internal.js"'],
  ]);
  assert.equal(result.native.length, 4);
  assert.deepEqual(result.forbidden, ["apps/api/src/index.ts -> @ezpos/contracts/dist/internal.js"]);
});

test("app-to-app imports cannot use POS or native exceptions", () => {
  const result = review([
    ["apps/web-pos/src/App.tsx", 'import("../../../apps/api/src/routes.js")'],
    ["apps/desktop/src/preload/index.ts", 'import type { Cart } from "ezpos-mobile/src/cart"'],
    ["apps/mobile/app/index.tsx", 'export * from "../../../apps/web-pos/src/App"'],
    ["apps/api/src/index.ts", 'import desktop = require("ezpos-desktop")'],
  ]);
  assert.equal(result.forbidden.length, 4);
  assert.deepEqual(result.native, []);
  assert.deepEqual(result.features, []);
});

test("nested application roots reject imports in both directions and between siblings", () => {
  const storefront = "apps/storefront/src/page.tsx";
  const web = "apps/web-pos/src/App.tsx";
  for (const [file, specifier] of [
    [storefront, "../../../apps/web-pos/src/App"],
    [storefront, "@/../../../apps/api/src/server"],
    [storefront, "ezpos-mobile"],
    [web, "../../../apps/storefront/src/page"],
    [web, "../../../APPS/StoreFront/src/page.tsx?raw"],
    [web, "../../../node_modules/ezposstorefront/src/page"],
    [web, "ezposstorefront"],
    [web, "apps/storefront"],
    ["apps/storefront-admin/src/page.tsx", "../../storefront/src/page"],
    ["apps/website/src/page.tsx", "ezposstorefront/src/page"],
  ]) {
    assert.deepEqual(violations(file, 'import "' + specifier + '"'), [file + " -> " + specifier]);
  }
});

test("nested aliases retain the full root, preserve source casing and require a segment boundary", () => {
  const file = "apps/storefront/src/app/page.tsx";
  const source = 'import "@/Cart"; import "../Cart"; import "ezposstorefront/src/Cart";';
  assert.deepEqual(violations(file, source), []);
  assert.deepEqual(imports(file, source).map(edge => edge.target), Array(3).fill("apps/storefront/src/Cart"));
  assert.deepEqual(violations("apps/web-pos/src/App.tsx", 'import "apps/storefront-kit"; import "ezposstorefront-kit";'), []);
});

test("type queries, explicitly typed imports, mixed bindings and side effects", () => {
  const source = [
    'import type { A } from "./a";',
    'import { type B } from "./b";',
    'export type * from "./c";',
    'export { type D } from "./d";',
    'type E = import("./e").Data;',
    'import { type F, f } from "./f";',
    'import g, { type G } from "./g";',
    'import "./h";',
    'import type { I } from "./i"; require("./i");',
  ].join("\n");
  assert.deepEqual(imports("file.ts", source).map(e => e.typeOnly),
    [true, true, true, true, true, false, false, false, false]);
});

test("runtime reverse dependencies create cycles, type references and test callers do not", () => {
  const base = "apps/api/src/modules/";
  const a = base + "auth/checkout.ts", b = base + "sales/create.ts";
  const forward = [a, 'import { sell } from "../sales/create.js"'];
  const before = review([
    forward,
    [b, 'import type { Register } from "../auth/register.js"'],
    [base + "sales/create.test.ts", 'require("../auth/register.js")'],
  ]);
  assert.deepEqual(before.backend, []);
  assert.deepEqual(before.report.backend.inventory.sales.typeTargets, ["auth"]);
  assert.deepEqual(before.report.backend.summary,
    {domains: 2, runtime: 1, typeOnly: 1, pairs: 1, reciprocalPairs: 0, cycleEdges: 0});
  const after = review([forward, [b, 'require("../auth/register.js")']]);
  assert.deepEqual(after.backend, [
    a + " -> " + base + "sales/create",
    b + " -> " + base + "auth/register",
  ]);
  assert.equal(after.report.backend.summary.reciprocalPairs, 1);
});

test("sales cannot load authentication adapters even without a reverse edge", () => {
  const file = "apps/api/src/modules/sales/queries/register.ts";
  for (const statement of [
    'import { pay } from "../../auth/counter.js"',
    'export { resolvePack } from "../../auth/advancedBaskets.js"',
    'await import("../../auth/registerPricing.js")',
    'require("../../auth/stockChoices.js")',
  ]) {
    assert.equal(review([[file, statement]]).forbidden.length, 1);
  }
  assert.deepEqual(review([[file, 'import { resolvePack } from "../../uom/resolvePack.js"']]).forbidden, []);
});

test("longer cycles include lazy imports and re-exports, excluding one-way dependencies", () => {
  const base = "apps/api/src/modules/";
  const result = review([
    [base + "a/index.ts", 'import("../b/index.js"); import "../d/index.js";'],
    [base + "b/index.ts", 'export * from "../c/index.js"'],
    [base + "c/index.ts", 'import a = require("../a/index.js")'],
    [base + "d/index.ts", 'import "./helper.js"'],
  ]);
  assert.equal(result.backend.length, 3);
  assert.equal(result.report.backend.summary.reciprocalPairs, 0);
  assert.deepEqual(result.report.backend.inventory.a.runtimeTargets, ["b", "d"]);
  assert.equal(result.report.backend.inventory.d.runtime, 0);
});

test("literal wrappers and CommonJS calls cannot conceal backend reverse dependencies", () => {
  const base = "apps/api/src/modules/";
  for (const reverse of [
    'import(("../a/index.js"))',
    'import("../a/index.js" as const)',
    'import("../a/index.js" satisfies string)',
    'import(<string>"../a/index.js")',
    'module.require("../a/index.js"!)',
    '(require)("../a/" + "index.js")',
    'import(`../${"a"}/index.js`)',
  ]) {
    const result = review([
      [base + "a/index.ts", 'import "../b/index.js"'],
      [base + "b/index.ts", reverse],
    ]);
    assert.deepEqual(result.backend, [
      base + "a/index.ts -> " + base + "b/index",
      base + "b/index.ts -> " + base + "a/index",
    ], reverse);
  }
  assert.deepEqual(imports("file.ts", 'other.require("a"); import("../a/" + variable); import(`../${name}`);'), []);
});

test("exact exceptions fail on new, moved, stale and duplicate entries", () => {
  const old = "a/one.ts -> b/private", moved = "a/two.ts -> b/private";
  assert.deepEqual(compareEdges([old], [old]), []);
  assert.deepEqual(compareEdges([moved], [old]), [moved, "Remove obsolete exception: " + old]);
  assert.deepEqual(compareEdges([old], [old, old]), ["Duplicate exception: " + old]);
});

test("backend inline type specifiers still load modules under verbatimModuleSyntax", () => {
  const source = [
    'import { type A } from "./a.js";',
    'export { type B } from "./b.js";',
    'import type { C } from "./c.js";',
    'export type { D } from "./d.js";',
  ].join("\n");
  assert.deepEqual(imports("apps/api/src/item.ts", source).map(e => e.typeOnly),
    [false, false, true, true]);
});
