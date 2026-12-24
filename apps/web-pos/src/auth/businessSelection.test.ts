import { expect, it } from "vitest";
import { selectBusiness } from "./businessSelection";

const shops = [{businessId: 33}, {businessId: 34}];
it("binds the requested membership regardless of list order", () => {
  expect(selectBusiness(shops, "34")).toBe(shops[1]);
  expect(selectBusiness([...shops].reverse(), "33")).toBe(shops[0]);
});
it("only defaults when there is a single unambiguous choice", () => {
  expect(selectBusiness(shops, null)).toBeUndefined();
  expect(selectBusiness(shops.slice(1), null)).toBe(shops[1]);
  for (const bad of ["", "0", "35", "33x", "3.3e1"]) {
    expect(selectBusiness(shops.slice(0,1), bad)).toBeUndefined();
  }
});
