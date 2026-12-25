import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { RecordPaymentDialog, type PaymentTarget } from "./RecordPaymentDialog";

const { submitPayment, verifyPin } = vi.hoisted(() => ({ submitPayment: vi.fn(), verifyPin: vi.fn() }));
vi.mock("../hooks/useDueManagement", () => ({
  useRecordCustomerPayment: () => ({ mutateAsync: submitPayment, isPending: false }),
  useRecordSupplierPayment: () => ({ mutateAsync: submitPayment, isPending: false }),
}));
vi.mock("@/components/ui/toast", () => ({ toast: { add: vi.fn() } }));
vi.mock("@/api/axios.js", () => ({ default: { post: verifyPin } }));

beforeEach(() => { submitPayment.mockReset(); verifyPin.mockReset(); });

const targets = [
  { kind: "customer", saleId: 42, customerName: "Customer", invoiceNumber: "S-42", outstandingAmount: 100 },
  { kind: "supplier", purchaseId: 43, supplierName: "Supplier", purchaseInvoice: "P-43", outstandingAmount: 100 },
] as const satisfies readonly PaymentTarget[];

it.each(targets)("updates the $kind overpayment warning when the amount changes", (target) => {
  render(<RecordPaymentDialog target={target} open onOpenChange={vi.fn()} />);
  const amount = screen.getByLabelText("Amount");
  const submit = screen.getByRole("button", { name: "Record payment" });
  fireEvent.change(amount, { target: { value: "101" } });
  expect(screen.getByText(/exceeds the outstanding balance/)).toBeVisible();
  expect(submit).toBeDisabled();
  fireEvent.change(amount, { target: { value: "100" } });
  expect(screen.queryByText(/exceeds the outstanding balance/)).toBeNull();
  expect(submit).toBeEnabled();
  expect(submitPayment).not.toHaveBeenCalled();
});

it.each([
  [targets[0], "Payment of 100.00 exceeds the outstanding balance of 50.00 on invoice S-42."],
  [targets[1], "Payment cannot be greater than the available received balance (50.00)."],
] as const)("clears a server amount limit warning when correcting a %o payment", async (target, message) => {
  submitPayment.mockRejectedValueOnce({ response: { data: { message } } });
  render(<RecordPaymentDialog target={target} open onOpenChange={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Record payment" }));
  await screen.findByText(message);
  fireEvent.change(screen.getByLabelText("Amount"), { target: { value: "50" } });
  await waitFor(() => expect(screen.queryByText(message)).toBeNull());
  expect(submitPayment).toHaveBeenCalledTimes(1);
});

it.each(targets)("reuses the $kind payment key after a lost response", async (target) => {
  submitPayment.mockRejectedValueOnce(new Error("Response lost")).mockResolvedValueOnce({});
  const onOpenChange = vi.fn();
  render(<RecordPaymentDialog target={target} open onOpenChange={onOpenChange} />);

  fireEvent.click(screen.getByRole("button", { name: "Record payment" }));
  await screen.findByText("Response lost");
  fireEvent.click(screen.getByRole("button", { name: "Record payment" }));
  await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));

  expect(submitPayment).toHaveBeenCalledTimes(2);
  const [first, retry] = submitPayment.mock.calls;
  expect(first?.[0].idempotencyKey).toMatch(/^[a-f0-9]{32}$/);
  expect(retry?.[0]).toEqual(first?.[0]);
});

it("resubmits the same supplier reference and request after location-scoped manager approval", async () => {
  const reviewKey = "a".repeat(64);
  const approvalToken = "b".repeat(48);
  submitPayment.mockRejectedValueOnce({ response: { data: {
    code: "FINANCIAL_APPROVAL_REQUIRED", details: { opType: "purchase.disbursement", reviewKey, locationId: 6 },
  } } }).mockResolvedValueOnce({});
  verifyPin.mockResolvedValueOnce({ data: { data: { approvalToken } } });
  const onOpenChange = vi.fn();
  render(<RecordPaymentDialog target={targets[1]} open onOpenChange={onOpenChange} />);

  fireEvent.change(screen.getByLabelText("Payment reference"), { target: { value: "BANK-713" } });
  fireEvent.click(screen.getByRole("button", { name: "Record payment" }));
  const pin = await screen.findByLabelText("Manager PIN");
  fireEvent.change(pin, { target: { value: "395814" } });
  fireEvent.keyDown(pin, { key: "Enter" });
  await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));

  expect(verifyPin).toHaveBeenCalledWith("/manager-approval/verify", {
    pin: "395814", opType: "purchase.disbursement", payload: { reviewKey, locationId: 6 },
  });
  const [first, approved] = submitPayment.mock.calls;
  expect(first?.[0].externalReference).toBe("BANK-713");
  expect(approved?.[0]).toEqual({ ...first?.[0], approvalToken });
});
