import { render, renderHook, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useForm } from "react-hook-form";
import { expect, it, vi } from "vitest";
import "@/i18n/index.js";
import { toast } from "@/components/ui/toast.js";
import type { CartSchemaType, SaleCharge } from "../../../schemas/cart.schema.js";
import { CartAdjustments } from "../CartAdjustments.js";

vi.mock("@/components/ui/toast.js", () => ({ toast: { add: vi.fn() } }));

function setup(charges: SaleCharge[] = [], showCoupon = true, hasItems = true) {
  const { result } = renderHook(() => useForm<CartSchemaType>({
    defaultValues: { charges, couponCode: "SAVE", customerId: 17 },
  }));
  const form = result.current;
  render(<CartAdjustments form={form} showCoupon={showCoupon} hasItems={hasItems} />);
  return { form, user: userEvent.setup() };
}

it("keeps a restored coupon when editing is unavailable and disables charges for an empty cart", () => {
  const { form } = setup([], false, false);
  expect(screen.queryByPlaceholderText("Coupon code (optional)")).toBeNull();
  expect(form.getValues("couponCode")).toBe("SAVE");
  expect(screen.getByRole("button", { name: "Add charges" })).toBeDisabled();
});

it("edits the existing coupon field in uppercase and clears it without an empty string", async () => {
  const { form, user } = setup();
  const input = screen.getByPlaceholderText("Coupon code (optional)");
  expect(input).toHaveValue("SAVE");
  expect(input).toHaveAttribute("maxlength", "60");
  await user.clear(input);
  expect(form.getValues("couponCode")).toBeUndefined();
  await user.type(input, "off-2");
  expect(form.getValues("couponCode")).toBe("OFF-2");
  expect(form.getValues("customerId")).toBe(17);
});

it("rounds a named charge once, shows the total and removes only the selected row", async () => {
  const existing = { label: "Delivery", amount: 0.29 };
  const { form, user } = setup([existing]);
  await user.click(screen.getByRole("button", { name: "Charges (1) · ৳0.29" }));
  const label = await screen.findByLabelText("Label");
  const amount = screen.getByLabelText("Amount");
  expect(label).toHaveAttribute("id", "charge-label");
  expect(amount).toHaveAttribute("id", "charge-amount");
  await user.type(label, " Packing ");
  await user.type(amount, "1.149");
  await user.click(screen.getByRole("button", { name: "Add" }));
  const added = { label: "Packing", amount: 1.15 };
  expect(form.getValues("charges")).toEqual([existing, added]);
  expect(label).toHaveValue("");
  expect(amount).toHaveValue("");
  await user.click(screen.getByRole("button", { name: "Remove Delivery" }));
  expect(form.getValues("charges")).toEqual([added]);
  expect(form.getValues("couponCode")).toBe("SAVE");
  await user.click(screen.getByRole("button", { name: "Done" }));
  expect(await screen.findByRole("button", { name: "Charges (1) · ৳1.15" })).toBeVisible();
});

it("rejects missing labels, invalid amounts and a twenty-first charge without mutating the cart", async () => {
  const charges = Array.from({ length: 20 }, (_, i) => ({ label: "Extra " + i, amount: 1 }));
  const { user, form } = setup(charges);
  await user.click(screen.getByRole("button", { name: "Charges (20) · ৳20.00" }));
  const add = await screen.findByRole("button", { name: "Add" });
  await user.click(add);
  expect(toast.add).toHaveBeenLastCalledWith({ type: "error", description: "Enter a charge label." });
  await user.type(screen.getByLabelText("Label"), "Packing");
  const amount = screen.getByLabelText("Amount");
  await user.type(amount, "-5");
  await user.click(add);
  expect(toast.add).toHaveBeenLastCalledWith({ type: "error", description: "Enter a valid amount." });
  await user.clear(amount);
  await user.type(amount, "5");
  await user.click(add);
  expect(toast.add).toHaveBeenLastCalledWith({ type: "error", description: "Up to 20 charges per sale." });
  expect(form.getValues("charges")).toEqual(charges);
});
