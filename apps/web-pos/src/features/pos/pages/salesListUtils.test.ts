import { expect, it } from "vitest";
import { serialReturnSelection } from "./salesListUtils.js";

const line = {
  saleItemsId: 7,
  trackingType: "serial" as const,
  soldQuantity: 2,
  returnableSerials: [{ id: 41, serialNumber: "A" }, { id: 42, serialNumber: "B" }],
};

it("sends the chosen serial first and the remaining serial on a subsequent return", () => {
  expect(serialReturnSelection(line, 1, [42])).toEqual([{ saleItemId: 7, serialIds: [42] }]);
  const afterReturn = { ...line, returnableSerials: line.returnableSerials.slice(0, 1) };
  expect(serialReturnSelection(afterReturn, 1)).toEqual([{ saleItemId: 7, serialIds: [41] }]);
});

it("blocks ambiguous partial returns and preserves whole-line and untracked requests", () => {
  expect(() => serialReturnSelection(line, 1)).toThrow(/Refresh/);
  expect(serialReturnSelection(line, 2)).toEqual([]);
  expect(serialReturnSelection({ ...line, trackingType: "none" }, 1)).toEqual([]);
});
