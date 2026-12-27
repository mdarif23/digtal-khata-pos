import { expect, it } from "vitest";
import { buildDrawerKick, buildReceiptEscPos } from "./escpos.js";

it("keeps printer controls out of receipt text and reprints", () => {
  const controls = String.fromCharCode(...buildDrawerKick(), 0x10, 0x14, 0x01, 0x1d, 0x56);
  const ticket = {
    shopName: "Shop" + controls,
    cashier: "Staff" + controls,
    lines: [{ name: controls + "Tea", quantity: 1, unitPrice: 10, lineTotal: 10 }],
    subtotal: 10, discount: 0, vat: 0, finalTotal: 10,
    footer: "Thanks\nVisit again" + controls,
  };
  for (const bytes of [buildReceiptEscPos(ticket), buildReceiptEscPos(ticket)]) {
    const text = String.fromCharCode(...bytes);
    expect(text).toContain("Thanks\nVisit again");
    expect(text).not.toContain("\x1bp");
    expect(text).not.toContain("\x10");
    expect(text.split("\x1dV")).toHaveLength(2);
    expect(text.endsWith("\x1dVB\0")).toBe(true);
  }
  expect([...buildDrawerKick()]).toEqual([0x1b, 0x70, 0x00, 0x19, 0xfa]);
});
