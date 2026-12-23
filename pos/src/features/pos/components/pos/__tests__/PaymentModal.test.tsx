import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PaymentModal } from "../PaymentModal";
import { useOfflineStore } from "../../../offline/offlineStore.js";
import { cartSchema, type CartSchemaType } from "../../../schemas/cart.schema";

// The modal fetches the customer's store-credit / loyalty balances while it
// is open — mocked here so tests control the numbers. The factory default
// keeps the older tests (which never call mockBalances) resolving quietly.
vi.mock("../../../../../api/axios.js", () => ({
  default: {
    get: vi.fn().mockResolvedValue({ data: { data: { balance: 0 } } }),
  },
}));

import axios from "../../../../../api/axios.js";

const mockedGet = vi.mocked(axios.get);

function mockBalances({
  storeCredit = 500,
  loyaltyBalance = 2000,
  loyaltyConfig = {
    redeemValue: 10,
    earnRate: 1,
    minRedemptionPoints: 0,
    maxRedemptionPointsPerSale: null,
  },
  creditLimit = null,
  creditAvailable = null,
}: {
  storeCredit?: number | null;
  loyaltyBalance?: number | null;
  loyaltyConfig?:
    | {
        redeemValue: number;
        earnRate: number;
        minRedemptionPoints: number;
        maxRedemptionPointsPerSale: number | null;
      }
    | null;
  creditLimit?: number | null;
  creditAvailable?: number | null;
} = {}) {
  mockedGet.mockImplementation(async (url: string) => {
    if (url === "/pos-settings") return { data: { data: { creditSalesPaused: false } } };
    if (url.includes("/store-credit"))
      return { data: { data: { balance: storeCredit } } };
    if (url.includes("/loyalty/config"))
      return { data: { data: loyaltyConfig } };
    if (url.includes("/loyalty"))
      return { data: { data: { balance: loyaltyBalance } } };
    if (url.includes("/credit-summary"))
      return {
        data: { data: { creditLimit, outstanding: 0, available: creditAvailable } },
      };
    throw new Error(`Unexpected GET ${url}`);
  });
}

// The checkout payment modal. The BACKEND re-validates every payment, but
// these tests pin what the cashier can even submit: exact totals for splits,
// references for digital methods, and a customer for the due part.

function Harness({
  finalTotal = 100,
  quotePending = false,
  customerId = null,
  onVerifiedCard,
  deliveryFee,
}: {
  finalTotal?: number;
  quotePending?: boolean;
  customerId?: number | null;
  onVerifiedCard?: () => void;
  deliveryFee?: number;
}) {
  const form = useForm<CartSchemaType>({
    resolver: zodResolver(cartSchema),
    defaultValues: {
      saleDate: new Date(),
      customerId,
      payments: [{ method: "cash" }],
      discount: null,
      vatPercent: null,
    } as any,
  });
  (window as unknown as Record<string, unknown>).__cartForm = form;
  // Phase 6: the Due panel reads the customers LIST from TanStack Query —
  // the harness provides a client (retry off, frozen cache: no refetch
  // noise). Assertions below are unchanged.
  return (
    <QueryClientProvider client={paymentTestQueryClient}>
      <PaymentModal
        finalTotal={finalTotal}
        quotePending={quotePending}
        form={form}
        isPaymentDialogOpen
        setIsPaymentDialogOpen={() => {}}
        onVerifiedCard={onVerifiedCard}
        deliveryFee={deliveryFee}
      />
    </QueryClientProvider>
  );
}

const paymentTestQueryClient = new QueryClient({
  defaultOptions: { queries: { retry: false, staleTime: Infinity } },
});

const confirm = () => screen.getByRole("button", { name: "Confirm Payment" });

describe("PaymentModal", () => {
  it("does not wait for a server quote when collecting cash offline", async () => {
    const user = userEvent.setup();
    const { online } = useOfflineStore.getState();
    useOfflineStore.setState({ online: false });
    try {
      const { unmount } = render(<Harness quotePending />);
      await user.click(screen.getByRole("button", { name: "Exact" }));
      expect(confirm()).toBeEnabled();
      unmount();
    } finally {
      useOfflineStore.setState({ online });
    }
  });

  it("waits for the current quote and checks cash against the updated total", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<Harness quotePending />);
    await user.click(screen.getByRole("button", { name: "Exact" }));
    expect(confirm()).toBeDisabled();
    rerender(<Harness finalTotal={120} />);
    expect(confirm()).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Exact" }));
    expect(confirm()).toBeEnabled();
  });

  it("validates delivery details before verified checkout and clears them when delivery is turned off", async () => {
    const user = userEvent.setup();
    const start = vi.fn();
    mockedGet.mockImplementation(async (url: string) => ({ data: { data: url === "/sales/delivery-zones" ? [
      { id: 12, name: "Dhaka", areas: ["Banani"], storefrontName: "Main Store" },
    ] : { balance: 0 } } }));
    const { rerender } = render(<Harness onVerifiedCard={start} />);
    const toggle = screen.getByRole("checkbox", { name: "Deliver this sale" });
    await user.click(toggle);
    await user.click(screen.getByRole("button", { name: "Card" }));
    const zone = await screen.findByRole("option", { name: /Dhaka/ });
    await user.selectOptions(screen.getByLabelText("Delivery zone"), zone);
    expect(screen.getByRole("button", { name: "Pay with SSLCommerz" })).toBeDisabled();
    expect(confirm()).toBeDisabled();
    rerender(<Harness onVerifiedCard={start} finalTotal={160} deliveryFee={60} />);
    expect(screen.getByText("Delivery fee")).toBeInTheDocument();
    const form = (window as unknown as { __cartForm: ReturnType<typeof useForm<CartSchemaType>> }).__cartForm;
    expect(form.getValues("payments.0.amount")).toBe(160);
    await user.click(screen.getByRole("button", { name: "Pay with SSLCommerz" }));
    expect(await screen.findByText("Enter the full delivery address")).toBeInTheDocument();
    expect(start).not.toHaveBeenCalled();
    await user.type(screen.getByLabelText("Recipient name"), "Delivery Recipient");
    await user.type(screen.getByLabelText("Mobile number"), "01700000001");
    await user.type(screen.getByLabelText("Shipping address"), "12/A Road, Dhaka");
    await user.click(screen.getByRole("button", { name: "Pay with SSLCommerz" }));
    await waitFor(() => expect(start).toHaveBeenCalledOnce());
    await user.click(toggle);
    expect(screen.queryByLabelText("Shipping address")).not.toBeInTheDocument();
    rerender(<Harness onVerifiedCard={start} />);
    expect(form.getValues("payments.0.amount")).toBe(100);
    await user.click(toggle);
    expect(screen.getByLabelText("Shipping address")).toHaveValue("");
  });

  it("shows the total and enables Confirm only when cash covers it", async () => {
    const user = userEvent.setup();
    render(<Harness finalTotal={100} />);

    expect(screen.getByText(/Total due:/)).toBeInTheDocument();
    expect(confirm()).toBeDisabled();

    await user.click(screen.getByRole("button", { name: "Exact" }));
    expect(confirm()).toBeEnabled();
    expect(screen.getByText("Change to give")).toBeInTheDocument();
  });

  it("charges the quoted final total as-is (coupon/inclusive-tax safe)", async () => {
    // A1-002/A1-003: the modal must charge the authoritative quote total —
    // a coupon-discounted or inclusive-tax total cannot be re-derived from
    // afterDiscount + vat (that double-counts tax and misses the coupon).
    const user = userEvent.setup();
    // Items total 100, coupon takes 15 → quote finalTotal 85.
    render(<Harness finalTotal={85} />);

    expect(screen.getByText(/Total due:/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Exact" }));
    expect(confirm()).toBeEnabled();
  });

  it("shows what is still owed when tendered falls short", async () => {
    const user = userEvent.setup();
    render(<Harness finalTotal={100} />);

    await user.type(screen.getByLabelText("Cash Receive"), "50");
    expect(screen.getByText("Still owed")).toBeInTheDocument();
    expect(screen.getByText("৳50.00")).toBeInTheDocument();
    expect(confirm()).toBeDisabled();
  });

  it("requires a reference before a card payment can be confirmed", async () => {
    const user = userEvent.setup();
    render(<Harness finalTotal={100} />);

    await user.click(screen.getByRole("button", { name: "Card" }));
    expect(confirm()).toBeDisabled();

    await user.type(
      screen.getByLabelText(/Transaction ID/),
      "abc", // 3 chars — below the 6-char rule
    );
    expect(confirm()).toBeDisabled();

    await user.type(
      screen.getByLabelText(/Transaction ID/),
      "DEF456", // now 9 chars
    );
    expect(confirm()).toBeEnabled();
  });

  it("splits cash + due for a customer and fills the remainder", async () => {
    const user = userEvent.setup();
    render(<Harness finalTotal={100} customerId={5} />);

    await user.click(screen.getByRole("button", { name: "Split" }));
    expect(confirm()).toBeDisabled();

    // P3 Phase 1 (F5): the split builder is an arbitrary row list — the old
    // fixed cash/bangla_qr/due trio is gone. Split seeds cash + Bangla QR:
    // fill the cash row, switch row 2 to Due, and fill the remainder onto
    // the customer's account.
    await user.type(screen.getByLabelText("Cash amount"), "40");
    await user.selectOptions(screen.getByLabelText("Tender method 2"), "due");
    const fillButtons = screen.getAllByRole("button", { name: "Fill" });
    await user.click(fillButtons[fillButtons.length - 1]!);
    expect(screen.getByText("Remaining")).toBeInTheDocument();
    expect(confirm()).toBeEnabled();

    const payments = (
      (window as unknown as Record<string, any>).__cartForm as {
        getValues: (n: string) => any;
      }
    ).getValues("payments");
    expect(payments[0]).toMatchObject({ method: "cash", amount: 40 });
    expect(payments[1]).toMatchObject({ method: "due", amount: 60 });
  });

  it("splits cash + store credit against the live balance (F5 generalization)", async () => {
    const user = userEvent.setup();
    mockBalances({ storeCredit: 60 });
    render(<Harness finalTotal={100} customerId={5} />);

    await user.click(screen.getByRole("button", { name: "Split" }));
    // The seeded Bangla QR row becomes a store-credit row — a tender the old
    // positional split builder could not express.
    await user.selectOptions(
      screen.getByLabelText("Tender method 2"),
      "store_credit",
    );
    await user.type(screen.getByLabelText("Cash amount"), "40");
    await user.type(screen.getByLabelText("Store credit amount"), "60");
    // The store-credit balance fetch must land before Confirm unlocks.
    await waitFor(() => expect(confirm()).toBeEnabled());
  });

  it("a walk-in (no customer) cannot add a due row in split payment", async () => {
    const user = userEvent.setup();
    render(<Harness finalTotal={100} customerId={null} />);

    await user.click(screen.getByRole("button", { name: "Split" }));
    // Add a row and try to switch it to Due — the option is disabled without
    // a customer (the backend also rejects customerless dues).
    await user.click(screen.getByRole("button", { name: "+ Add payment method" }));
    const rowSelect = screen.getByLabelText("Tender method 2");
    const dueOption = within(rowSelect).getByRole("option", { name: "Due" });
    expect(dueOption).toBeDisabled();
  });

  it.each([
    { scenario: "walk-in", customerId: null, methods: ["cash", "bangla_qr", "card", "gift_card"] },
    { scenario: "credit paused", customerId: 5, methods: ["cash", "bangla_qr", "card", "store_credit", "loyalty_points", "gift_card"] },
  ])("stops adding split rows when all eligible methods are used and reopens a freed method ($scenario)", async ({ customerId, methods }) => {
    const user = userEvent.setup();
    const paused = customerId !== null;
    mockedGet.mockImplementation(async (url: string) => ({
      data: { data: url === "/pos-settings" ? { creditSalesPaused: paused } : { balance: 0 } },
    }));
    try {
      render(<Harness customerId={customerId} />);
      if (paused) await screen.findByText(/Credit sales are paused/);
      await user.click(screen.getByRole("button", { name: "Split" }));
      const add = screen.getByRole("button", { name: "+ Add payment method" });
      const selected = () => screen.getAllByLabelText<HTMLSelectElement>(/^Tender method \d+$/)
        .map(row => row.value);
      for (let i = 2; i < methods.length; i++) await user.click(add);
      expect(selected()).toEqual(methods);
      expect(add).toBeDisabled();
      await user.click(add);
      expect(selected()).toEqual(methods);

      await user.click(screen.getByRole("button", { name: "Remove Card row" }));
      expect(add).toBeEnabled();
      await user.click(add);
      expect(selected()).toEqual([...methods.filter(method => method !== "card"), "card"]);
      expect(add).toBeDisabled();
    } finally {
      mockBalances();
    }
  });

  it("disables direct and split due payments on a LAN register with a customer", async () => {
    const user = userEvent.setup();
    mockedGet.mockImplementation(async (url: string) => ({
      data: { data: url === "/pos-settings" ? { creditSalesPaused: true } : { balance: 0 } },
    }));
    render(<Harness finalTotal={100} customerId={5} />);
    await screen.findByText(/Credit sales are paused/);
    expect(screen.getByRole("button", { name: "Due" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Split" }));
    const methods = screen.getByLabelText("Tender method 2");
    expect(within(methods).getByRole("option", { name: "Due" })).toBeDisabled();
    expect(within(methods).getByRole("option", { name: "Card" })).toBeEnabled();
    mockBalances();
  });

  it("limits a managed store to cash before payment",async()=>{
    mockedGet.mockImplementation(async (url:string)=>({data:{data:url==="/pos-settings"
      ? {creditSalesPaused:true,storeMode:true} : {balance:0}}}));
    render(<Harness finalTotal={100} customerId={5}/>);
    await screen.findByText(/Use cash here/);
    for(const name of ["Split","Card","Bangla QR","Due","Gift card"])
      expect(screen.getByRole("button",{name})).toBeDisabled();
    expect(screen.getByRole("button",{name:"Cash"})).toBeEnabled();
    mockBalances();
  });

  it("blocks due and store-credit methods without a customer", async () => {
    render(<Harness finalTotal={100} customerId={null} />);
    expect(screen.getByRole("button", { name: "Due" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Store credit" })).toBeDisabled();
  });
});

describe("PaymentModal — balance tenders (store credit / loyalty)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("enables store credit when the balance covers the total", async () => {
    const user = userEvent.setup();
    mockBalances({ storeCredit: 500 });
    render(<Harness finalTotal={100} customerId={5} />);

    await user.click(screen.getByRole("button", { name: "Store credit" }));
    await screen.findByText("৳500.00");
    expect(confirm()).toBeEnabled();
  });

  it("blocks store credit beyond the balance and shows the shortfall", async () => {
    const user = userEvent.setup();
    mockBalances({ storeCredit: 40 });
    render(<Harness finalTotal={100} customerId={5} />);

    await user.click(screen.getByRole("button", { name: "Store credit" }));
    await screen.findByText("৳40.00");
    expect(confirm()).toBeDisabled();
    expect(screen.getByText(/Insufficient store credit — ৳60\.00 short/)).toBeInTheDocument();
  });

  it("blocks store credit while the balance is unavailable", async () => {
    const user = userEvent.setup();
    // A rejected balance fetch must never guess a number — the button stays
    // disabled until the real balance is readable.
    mockedGet.mockImplementation(async (url: string) => {
      if (url.includes("/store-credit"))
        throw new Error("network down");
      return { data: { data: {} } };
    });
    render(<Harness finalTotal={100} customerId={5} />);

    await user.click(screen.getByRole("button", { name: "Store credit" }));
    await screen.findByText(/balance unavailable/);
    expect(confirm()).toBeDisabled();
  });

  it("enables loyalty points and shows the points conversion", async () => {
    const user = userEvent.setup();
    mockBalances({ loyaltyBalance: 2000, loyaltyConfig: { redeemValue: 10, earnRate: 1, minRedemptionPoints: 0, maxRedemptionPointsPerSale: null } });
    render(<Harness finalTotal={100} customerId={5} />);

    await user.click(screen.getByRole("button", { name: "Loyalty points" }));
    await screen.findByText("10 pts");
    expect(screen.getByText("2,000")).toBeInTheDocument();
    expect(confirm()).toBeEnabled();
  });

  it("blocks loyalty points beyond the balance", async () => {
    const user = userEvent.setup();
    mockBalances({ loyaltyBalance: 5, loyaltyConfig: { redeemValue: 10, earnRate: 1, minRedemptionPoints: 0, maxRedemptionPointsPerSale: null } });
    render(<Harness finalTotal={100} customerId={5} />);

    await user.click(screen.getByRole("button", { name: "Loyalty points" }));
    await screen.findByText(/Insufficient points — balance 5\.00, needs 10\.00/);
    expect(confirm()).toBeDisabled();
  });

  it("blocks loyalty points under the per-sale redemption cap", async () => {
    const user = userEvent.setup();
    mockBalances({ loyaltyBalance: 2000, loyaltyConfig: { redeemValue: 10, earnRate: 1, minRedemptionPoints: 0, maxRedemptionPointsPerSale: 5 } });
    render(<Harness finalTotal={100} customerId={5} />);

    await user.click(screen.getByRole("button", { name: "Loyalty points" }));
    await screen.findByText(/Capped at 5 points per sale/);
    expect(confirm()).toBeDisabled();
  });

  it("blocks loyalty points under the minimum redemption", async () => {
    const user = userEvent.setup();
    mockBalances({ loyaltyBalance: 2000, loyaltyConfig: { redeemValue: 10, earnRate: 1, minRedemptionPoints: 50, maxRedemptionPointsPerSale: null } });
    render(<Harness finalTotal={100} customerId={5} />);

    await user.click(screen.getByRole("button", { name: "Loyalty points" }));
    await screen.findByText(/needs at least 50 points/);
    expect(confirm()).toBeDisabled();
  });

  it("blocks loyalty points when the program is not active", async () => {
    const user = userEvent.setup();
    mockBalances({ loyaltyConfig: null });
    render(<Harness finalTotal={100} customerId={5} />);

    await user.click(screen.getByRole("button", { name: "Loyalty points" }));
    await screen.findByText(/Loyalty redemption is not available/);
    expect(confirm()).toBeDisabled();
  });
});
