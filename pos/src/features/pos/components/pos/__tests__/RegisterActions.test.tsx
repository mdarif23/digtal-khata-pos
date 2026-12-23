import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { RegisterActions } from "../RegisterActions";

const { post } = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock("@/api/axios", () => ({ default: { post } }));
const reply = (data: unknown) => ({ data: { data } });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

async function openCounter(blindCount:boolean, offline = 0) {
  const user = userEvent.setup();
  vi.stubGlobal("ezposDesktop", { terminalId: 9 });
  post.mockImplementation(async (_path, cmd) => {
    if (cmd.action === "local") return reply({});
    if (cmd.action === "status") {
      const blockers = { offline, payments: 0 };
      offline = 0;
      return reply({
        shift: { id: 8, registerName: "Main", expectedCash: 145, blindCount, closeWindow: "2026-12-15T07:20:00.000Z" },
        rights: { close: true }, drawers: [], blockers,
        denominationCounts: true, denominationValues: [100, 20, 0.25],
      });
    }
    if (cmd.action === "close") return reply({ ...cmd, expected: 145, difference: cmd.amount - 145 });
    throw Error("Unexpected operation");
  });
  const click = async (name: string) =>
    user.click(await screen.findByRole("button", { name }));
  render(<RegisterActions blocked={false} onCustomerSaved={vi.fn()} />);
  await click("Register");
  await screen.findByRole("button", { name: "Close shift" });
  return { click, user };
}

it("keeps a blind count private until the submitted sheet is acknowledged", async () => {
  const { click, user } = await openCounter(true);
  await click("Close shift");
  await click("Count denominations");
  const confirm = () => screen.getByRole("button", { name: "Confirm close shift" }) as HTMLButtonElement;
  const count = screen.getByLabelText("Count × 100.00");
  expect(confirm().disabled).toBe(true);
  await user.type(count, "1.2");
  expect(confirm().disabled).toBe(true);
  await user.clear(count);
  await user.type(count, "1");
  await user.type(screen.getByLabelText("Count × 0.25"), "2");
  await user.type(screen.getByLabelText("Closing notes (optional)"), " Counted ");
  expect(screen.getByText("Sheet total 100.50")).toBeTruthy();
  expect(screen.queryByText(/Expected|145|Short by|Over by/)).toBeNull();
  await click("Confirm close shift");
  await screen.findByText("Expected 145.00 · Difference -44.50");
  expect(post.mock.calls.at(-1)?.[1]).toMatchObject({
    action: "close", shiftId: 8, amount: 100.5, notes: "Counted", closeWindow: "2026-12-15T07:20:00.000Z",
    denominations: [{ value: 100, count: 1 }, { value: 0.25, count: 2 }],
  });
});

it("rechecks blockers and previews the visible variance", async () => {
  const { click, user } = await openCounter(false, 2);
  expect((screen.getByRole("button", { name: "Close shift" }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText(/2 offline baskets/)).toBeTruthy();
  await click("Refresh register");
  await click("Close shift");
  await user.type(screen.getByLabelText("Counted cash"), "144.99");
  expect(screen.getByText("Short by 0.01")).toBeTruthy();
});

async function chooseDue(batch?: boolean) {
  const user = userEvent.setup();
  vi.stubGlobal("ezposDesktop", { terminalId: 9 });
  const invoices = [
    { saleId: 24, invoice: "INV-A", balance: 20, customerId: 3, name: "Test" },
    {
      saleId: 22,
      invoice: "INV-B",
      balance: 12.35,
      customerId: 3,
      name: "Test",
    },
    { saleId: 18, invoice: "INV-C", balance: 11, customerId: 2, name: "Test" },
  ];
  post.mockImplementation(async (_path, cmd) => {
    if (cmd.action === "local") return reply({});
    if (cmd.action === "status")
      return reply({
        shift: { id: 8, registerName: "Main", expectedCash: 145 },
        rights: { collect: true, collectBatch: batch },
        drawers: [],
      });
    if (cmd.action === "invoices") return reply(invoices);
    if (cmd.action === "collect")
      return reply({
        ...cmd,
        allocations: [
          {
            invoice: "INV-A",
            saleId: 24,
            paymentId: 1,
            amount: 20,
            remaining: 0,
          },
          {
            invoice: "INV-B",
            saleId: 22,
            paymentId: 2,
            amount: 5,
            remaining: 7.35,
          },
        ],
      });
    throw Error("Unexpected operation");
  });
  const click = async (name: string | RegExp) =>
    user.click(await screen.findByRole("button", { name }));
  render(<RegisterActions blocked={false} onCustomerSaved={vi.fn()} />);
  await click("Register");
  await click("Collect due");
  await user.type(screen.getByLabelText("Invoice, name or phone"), "Test");
  await click("Find invoices");
  await click(/INV-A/);
  return { click, user };
}

it("keeps single-invoice collections available on older servers", async () => {
  const { user } = await chooseDue();
  expect(
    screen.queryByRole("button", { name: "Add another invoice" }),
  ).toBeNull();
  await user.type(screen.getByLabelText("Amount"), "10");
  expect(screen.getByText("Take exact cash. Remaining 10.00")).toBeTruthy();
});

it("reviews only one customer's allocations and resets the amount when the selection changes", async () => {
  const { user, click } = await chooseDue(true);
  await user.type(screen.getByLabelText("Amount"), "10");
  await click("Add another invoice");
  expect(screen.queryByText(/INV-C/)).toBeNull();
  await click("Add INV-B · Due 12.35");
  const confirm = () =>
    screen.getByRole("button", { name: "Confirm collect due" });
  const amount = screen.getByLabelText("Amount") as HTMLInputElement;
  expect(amount.value).toBe("");
  await user.type(amount, "20");
  expect((confirm() as HTMLButtonElement).disabled).toBe(true);
  await user.clear(amount);
  await user.type(amount, "25");
  expect(screen.getByText("INV-A · Pay 20.00 · Remaining 0.00")).toBeTruthy();
  expect(screen.getByText("INV-B · Pay 5.00 · Remaining 7.35")).toBeTruthy();
  await user.click(confirm());
  expect(
    await screen.findByText("INV-B · Paid 5.00 · Remaining 7.35"),
  ).toBeTruthy();
  expect(post).toHaveBeenCalledWith("/auth/device/operations", {
    action: "collect",
    key: expect.any(String),
    shiftId: 8,
    customerId: 3,
    amount: 25,
    allocations: [
      { saleId: 24, balance: 20, amount: 20 },
      { saleId: 22, balance: 12.35, amount: 5 },
    ],
  });
});
