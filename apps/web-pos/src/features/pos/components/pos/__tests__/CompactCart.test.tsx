import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useForm } from "react-hook-form";
import { afterEach, expect, it, vi } from "vitest";
import { useCustomerStore } from "@/store/useCustomerStore";
import { useCartStore } from "../../../stores/useCartStore";
import type { CartSchemaType } from "../../../schemas/cart.schema";
import type { CartTotalsView } from "../../../hooks/useCartTotals";
import { CartHeader } from "../CartHeader";
import CartItems, { CartCalculation } from "../CartItems";

const customer = { id: 44, name: "Test Customer", phone: "01612345678", address: "High Street" };
const originalAddCustomer = useCustomerStore.getState().addCustomer;
vi.mock("@/api/axios", () => ({ default: { get: vi.fn().mockResolvedValue({ data: [] }) } }));
vi.mock("@/components/ui/toast", () => ({ toast: { promise: (value: Promise<unknown>) => value } }));
vi.mock("@/hooks/usePermissions", () => ({ usePermissions: () => ({ hasPermission: () => false }) }));
vi.mock("@/features/customers/public/queries", () => ({ useCustomersQuery: () => ({ data: [customer] }) }));
vi.mock("@/features/products/public/catalog", () => ({ productCatalogActions: {}, useRegisterProducts: () => [] }));
vi.mock("../../../hooks/useSellUnits", () => ({ useSellUnits: () => ({ data: null }) }));
vi.mock("../../../offline/cartPersistence", () => ({ persistCartDebounced: vi.fn() }));
vi.mock("../PaymentModal", () => ({ PaymentModal: () => <button>Charge</button> }));
vi.mock("../HoldDropdownMenu", () => ({ HoldDropdownMenu: () => <button>Hold</button> }));
vi.mock("../ClearCartDialog", () => ({ ClearCartDialog: () => <button>Clear cart</button> }));
vi.mock("../DiscountModal", () => ({ DiscountModal: () => <button>Discount</button> }));

afterEach(() => {
  cleanup();
  useCartStore.setState({ cart: [] });
  useCustomerStore.setState({ addCustomer: originalAddCustomer, showCustomerInfo: null });
});

it("selects a newly saved customer in the current checkout without submitting it", async () => {
  const user = userEvent.setup();
  const parentSubmit = vi.fn();
  useCustomerStore.setState({ addCustomer: vi.fn().mockResolvedValue(customer) });
  function Checkout() {
    const form = useForm<CartSchemaType>();
    return <form onSubmit={parentSubmit}>
      <CartHeader form={form} cartItemCount={0} />
      <output>{form.watch("customerId")}</output>
    </form>;
  }
  render(<Checkout />);
  await user.click(screen.getByRole("button", { name: "Add a new customer" }));
  await user.type(await screen.findByLabelText("Name"), customer.name);
  await user.type(screen.getByLabelText("Phone"), customer.phone);
  await user.click(screen.getByRole("button", { name: "Save customer" }));
  await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("44"));
  expect(useCustomerStore.getState().showCustomerInfo).toEqual(customer);
  expect(parentSubmit).not.toHaveBeenCalled();
});

it("keeps customer details, item pricing and coupon controls reachable with totals and charge visible", async () => {
  const user = userEvent.setup();
  useCustomerStore.setState({ showCustomerInfo: customer });
  useCartStore.setState({ cart: ["Rice", "Shirt S", "Shirt L"].map((name, i) => ({
    id: i + 1, name, quantity: 1, trackingType: "none", variants: [{ id: i + 1, quantity: 2, sellingPrice: 10 }],
  })) as ReturnType<typeof useCartStore.getState>["cart"] });
  function Checkout() {
    const form = useForm<CartSchemaType>();
    const totals = { itemsBase: 30, itemsTotal: 30, finalTotal: 30 } as CartTotalsView;
    return <>
      <CartItems />
      <CartCalculation form={form} totals={totals} isPaymentDialogOpen={false} setIsPaymentDialogOpen={vi.fn()} />
    </>;
  }
  render(<Checkout />);
  const summary = screen.getByText(customer.name, { selector: "summary span" });
  expect(screen.getByText(customer.address)).not.toBeVisible();
  await user.click(summary);
  expect(screen.getByText(customer.address)).toBeVisible();
  await user.click(summary);
  expect(screen.getAllByRole("spinbutton", { name: "Quantity" })).toHaveLength(3);
  const pricing = screen.getByRole("button", { name: "Discount and pricing for Rice" });
  expect(pricing).toHaveAttribute("aria-expanded", "false");
  await user.click(pricing);
  expect(screen.getByLabelText("Item discount")).toBeVisible();
  await user.click(pricing);
  const coupon = screen.getByPlaceholderText("Coupon code (optional)");
  expect(coupon).not.toBeVisible();
  const adjustments = screen.getByText("Coupon and charges");
  await user.click(adjustments);
  fireEvent.change(coupon, { target: { value: "test" } });
  expect(screen.getByRole("button", { name: "Add charges" })).toBeVisible();
  await user.click(adjustments);
  expect(coupon).toHaveValue("TEST");
  expect(screen.getByText("Total due")).toBeVisible();
  expect(screen.getByRole("button", { name: "Charge" })).toBeVisible();
});
