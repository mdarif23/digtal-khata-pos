import { expect, it } from "vitest";
import { csvCell } from "./reportUtils";

it("neutralizes text formulas and preserves number cells, quoted text, and blanks", () => {
  for (const value of ["=1+1", "\t@formula", "\r\n\uFEFF+2", "\u00A0＝1+1", "-SUM(1)"]) {
    expect(csvCell(value)).toBe(`"'${value}"`);
  }
  expect(csvCell(-12)).toBe('"-12"');
  expect(csvCell('Tea, "large"')).toBe('"Tea, ""large"""');
  expect(csvCell(null)).toBe('""');
});
