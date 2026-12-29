import test from "node:test";
import assert from "node:assert/strict";
import { rememberedTill } from "../src/platform/rememberTill.ts";
const branch = { businessId: 1, locationId: 1, checkout: true };
const saved = JSON.stringify({origin:"local",businessId:1,locationId:1,terminalId:6});
test("returning phone checkout is scoped to server, shop, branch and checkout permission", () => {
  assert.equal(rememberedTill(saved,"local",branch),6);
  for (const change of [{businessId:2},{locationId:2},{checkout:false}])
    assert.equal(rememberedTill(saved,"local",{...branch,...change}),null);
  assert.equal(rememberedTill(saved,"other",branch),null);
});
test("missing or invalid values offer no checkout shortcut", () => {
  for (const raw of [null,"","{","null",...[-1,0,1.5,"6",2147483648].map(terminalId=>JSON.stringify({...JSON.parse(saved),terminalId}))])
    assert.equal(rememberedTill(raw,"local",branch),null);
});
