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
