import { describe, expect, it } from "vitest";
import { splitRow, splitTenderState } from "./splitTender.js";

const unlimited = { creditLimit: null, creditAvailable: null };

describe("split tender decisions", () => {
  it("rounds each allocation and fills only the selected row to the quoted total", () => {
    const rows = [splitRow("cash", 0.29), splitRow("card", 1.15), splitRow("due")];
    const state = splitTenderState(rows, 2, 7, false, unlimited);
    expect(state.remaining).toBe(0.56);
    expect(state.fillAmount(1)).toBe(1.71);
    expect(state.fillAmount(2)).toBe(0.56);
    expect(rows[1]?.amount).toBe(1.15);
    expect(rows[2]?.amount).toBeUndefined();
  });

  it("keeps a negative remainder visible but never fills a negative amount", () => {
    const state = splitTenderState([splitRow("cash", 12), splitRow("card", 1)], 10, null, false, unlimited);
    expect(state.remaining).toBe(-3);
    expect(state.fillAmount(0)).toBe(9);
    expect(state.fillAmount(1)).toBe(0);
  });

  it("reserves used methods for their own rows and gates customer-only methods", () => {
    const rows = [splitRow("cash"), splitRow("bangla_qr")];
    const walkIn = splitTenderState(rows, 100, null, false, unlimited);
    expect(walkIn.canSelect("cash", "cash")).toBe(true);
    expect(walkIn.canSelect("cash", "bangla_qr")).toBe(false);
    expect(walkIn.canSelect("bangla_qr")).toBe(false);
    expect(walkIn.canSelect("card")).toBe(true);
    expect(walkIn.canSelect("gift_card")).toBe(true);
    const customer = splitTenderState(rows, 100, 7, false, unlimited);
    const paused = splitTenderState(rows, 100, 7, true, unlimited);
    for (const method of ["due", "store_credit", "loyalty_points"] as const) {
      expect(walkIn.canSelect(method)).toBe(false);
      expect(customer.canSelect(method)).toBe(true);
      expect(paused.canSelect(method)).toBe(method !== "due");
    }
    expect(paused.canSelect("due", "due")).toBe(false);
  });

  it("warns only for a known credit limit and a due amount above the available balance", () => {
    const rows = [splitRow("cash", 8), splitRow("due", 2.01)];
    const check = (creditLimit: number | null, creditAvailable: number | null) =>
      splitTenderState(rows, 10.01, 7, false, { creditLimit, creditAvailable });
    expect(check(50, 2).dueAmount).toBe(2.01);
    expect(check(50, 2).creditShort).toBe(true);
    expect(check(50, 2.01).creditShort).toBe(false);
    expect(check(50, null).creditShort).toBe(false);
    expect(check(null, 2).creditShort).toBe(false);
  });

  it("starts electronic and gift references empty and omits them on other methods", () => {
    for (const method of ["card", "bangla_qr", "gift_card"] as const)
      expect(splitRow(method, 12)).toStrictEqual({ method, amount: 12, reference: "" });
    for (const method of ["cash", "due", "store_credit", "loyalty_points"] as const)
      expect(splitRow(method, 12)).toStrictEqual({ method, amount: 12 });
    expect(splitRow("card")).toStrictEqual({ method: "card", amount: undefined, reference: "" });
  });
});
