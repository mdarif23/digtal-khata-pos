import { describe, expect, it } from "vitest";
import { GS1_GROUP_SEPARATOR, parseGs1BatchLabel } from "../gs1BatchLabel";

describe("GS1 batch label", () => {
  it.each([
    "]d201095123456789011727123110LOT-17",
    `]C1010951234567890110LOT-17${GS1_GROUP_SEPARATOR}17271231`,
    "]e0010951234567890110LOT-17^17271231",
    "(01)09512345678901 (10)LOT-17 (17)271231",
    "https://id.gs1.org/01/09512345678901/10/LOT-17?17=271231",
    `]Q3010951234567890131030010151727123139221655${GS1_GROUP_SEPARATOR}10LOT-17`,
  ])("extracts the batch and expiry from %s", (label) => {
    expect(parseGs1BatchLabel(label, 2026)).toEqual({
      batchNumber: "LOT-17",
      expiryDate: "2027-12-31",
    });
  });

  it("interprets day 00 as the end of the month and resolves the two-digit year", () => {
    expect(parseGs1BatchLabel("(10)LOT-A(17)280200", 2026).expiryDate).toBe("2028-02-29");
    expect(parseGs1BatchLabel("(10)LOT-A(17)000101", 2099).expiryDate).toBe("2100-01-01");
  });

  it.each([
    "09512345678901",
    "]d2010951234567890110LOT17271231",
    "(10)LOT-A(15)271231",
    "(10)LOT-A(17)270229",
    "(10)LOT-A(17)271300",
    "(10)LOT-A(10)LOT-B(17)271231",
    "https://id.gs1.org/01/09512345678901/10/LOT-A?17=271231&17=280101",
  ])("rejects missing, ambiguous, or invalid data in %s", (label) => {
    expect(() => parseGs1BatchLabel(label, 2026)).toThrow();
  });
});
