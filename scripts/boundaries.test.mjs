import assert from "node:assert/strict";
import test from "node:test";
import { compareEdges, imports, review, violations } from "./boundaries.mjs";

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

test("public package imports and lazy routes pass, including feature index aliases", () => {
  const file = "pos/src/features/orders/view.ts";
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
  const file = "pos/src/features/orders/view.ts";
  assert.deepEqual(violations(file, 'import("/src/features/pos/stores/cart.ts?raw")'),
    [file + " -> pos/src/features/pos/stores/cart"]);
  assert.deepEqual(violations(file, 'import("/src/features/pos/index.ts")'), []);
});

test("feature APIs are flat, named and point to a real module", () => {
  const file = "pos/src/features/orders/page.tsx";
  const api = "pos/src/features/products/public/catalog-lookup.ts";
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
  const file = "pos/src/features/orders/retry.test.ts";
  for (const call of ["mock", "doMock", "unmock", "doUnmock", "importActual", "importMock"]) {
    assert.deepEqual(violations(file, `vi.${call}("@/features/pos/offline/db.js")`),
      [file + " -> pos/src/features/pos/offline/db"]);
    assert.deepEqual(violations(file, `vi.${call}("@/features/pos/public/backup")`), []);
  }
});

test("workspace links and Windows root casing cannot hide application or package sources", () => {
  const file = "pos/src/features/orders/view.ts";
  for (const specifier of [
    "../../../../node_modules/ezposbackend/src/server.ts",
    "../../../../ezposbackend/src/server.ts",
    "../../../../node_modules/@ezpos/pos-core/src/register.ts",
    "../../../../Packages/contracts/src/index.ts",
  ]) {
    assert.deepEqual(violations(file, `import "${specifier}"`), [file + " -> " + specifier]);
  }
  const mobile = "ezPosMobile/src/cart.ts";
  const target = "../node_modules/@ezpos/pos-core/src/register.ts";
  assert.deepEqual(review([[mobile, `import "${target}"`]]).native, [mobile + " -> " + target]);
  assert.deepEqual(violations(mobile, 'import "@ezpos/pos-core"; import "expo-sqlite"'), []);
});

test("private package paths are checked in desktop main/preload and both mobile trees", () => {
  const result = review([
    ["ezPosDesktop/src/main/index.ts", 'require("../../../packages/pos-core/src/trade.js")'],
    ["ezPosDesktop/src/preload/index.ts", 'export * from "@ezpos/contracts/src/checkout/v1"'],
    ["ezPosMobile/app/index.tsx", 'import("@ezpos/pos-core/src/trade")'],
    ["ezPosMobile/src/cart.ts", 'type Cart = import("../../packages/pos-core/src/cart").Cart'],
    ["ezPosMobile/index.ts", 'import "@ezpos/contracts"'],
    ["ezPosBackend/src/index.ts", 'import "@ezpos/contracts/dist/internal.js"'],
  ]);
  assert.equal(result.native.length, 4);
  assert.deepEqual(result.forbidden, ["ezPosBackend/src/index.ts -> @ezpos/contracts/dist/internal.js"]);
});

test("app-to-app imports cannot use POS or native exceptions", () => {
  const result = review([
    ["pos/src/App.tsx", 'import("../../ezPosBackend/src/routes.js")'],
    ["ezPosDesktop/src/preload/index.ts", 'import type { Cart } from "ezpos-mobile/src/cart"'],
    ["ezPosMobile/app/index.tsx", 'export * from "../../pos/src/App"'],
    ["ezPosBackend/src/index.ts", 'import desktop = require("ezpos-desktop")'],
  ]);
  assert.equal(result.forbidden.length, 4);
  assert.deepEqual(result.native, []);
  assert.deepEqual(result.features, []);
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
  const base = "ezPosBackend/src/modules/";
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
  const file = "ezPosBackend/src/modules/sales/queries/register.ts";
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
  const base = "ezPosBackend/src/modules/";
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
  const base = "ezPosBackend/src/modules/";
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
  assert.deepEqual(imports("ezPosBackend/src/item.ts", source).map(e => e.typeOnly),
    [false, false, true, true]);
});
