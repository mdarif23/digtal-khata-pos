import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createPaymentIntentApi, recoverPaymentIntentApi } from "../../../sales.api.js";
import { PaymentIntentDialog } from "../PaymentIntentDialog.js";

vi.mock("../../../sales.api.js",()=>({createPaymentIntentApi:vi.fn(),recoverPaymentIntentApi:vi.fn()}));
vi.mock("@/components/ui/toast.js",()=>({toast:{add:vi.fn()}}));
const pending={intentId:17,saleId:42,provider:"sslcommerz",amount:70,status:"pending",gatewayUrl:null,replayed:true};
const show=()=>render(<PaymentIntentDialog sale={{id:42,invoiceNumber:"A-42",dueAmount:70}} open onOpenChange={()=>{}}/>);
afterEach(()=>{cleanup();vi.resetAllMocks();});

it("recovers the same invoice after a lost reply without initiating a second session",async()=>{
  const user=userEvent.setup();
  vi.mocked(createPaymentIntentApi).mockRejectedValueOnce(new Error("Disconnected"));
  vi.mocked(recoverPaymentIntentApi).mockResolvedValueOnce(pending).mockResolvedValueOnce({...pending,status:"captured"});
  show();
  const start=screen.getByRole("button",{name:"Continue to payment"});
  const check=screen.getByRole("button",{name:"Check payment status"});
  await user.click(start);
  expect(start).toBeDisabled();
  await user.click(check);
  expect(await screen.findByText(/Payment #17/)).toBeInTheDocument();
  expect(recoverPaymentIntentApi).toHaveBeenCalledWith(42);
  expect(start).toBeDisabled();
  await user.click(check);
  expect(await screen.findByText(/Payment recorded/)).toBeInTheDocument();
  expect(createPaymentIntentApi).toHaveBeenCalledTimes(1);
});

it("does not redirect to an unrelated saved gateway URL", async () => {
  const user = userEvent.setup();
  vi.mocked(recoverPaymentIntentApi).mockResolvedValueOnce({ ...pending, gatewayUrl: "https://example.test/pay" });
  show();
  await user.click(screen.getByRole("button", { name: "Check payment status" }));
  expect(await screen.findByText(/Payment #17/)).toBeInTheDocument();
  expect(screen.queryByText("Resume payment")).not.toBeInTheDocument();
});

it("stops offering a resumed payment when the provider check fails or needs review",async()=>{
  const user=userEvent.setup();
  vi.mocked(recoverPaymentIntentApi).mockResolvedValueOnce({...pending,gatewayUrl:"https://sandbox.sslcommerz.com/pay"})
    .mockRejectedValueOnce(new Error("Offline")).mockResolvedValueOnce({...pending,status:"review"});
  show();
  const check=screen.getByRole("button",{name:"Check payment status"});
  await user.click(check);
  expect(await screen.findByText("Resume payment")).toBeInTheDocument();
  await user.click(check);
  expect(screen.queryByText("Resume payment")).not.toBeInTheDocument();
  await user.click(check);
  expect(await screen.findByText(/settlement review/)).toBeInTheDocument();
  expect(screen.getByRole("button",{name:"Continue to payment"})).toBeDisabled();
  expect(createPaymentIntentApi).not.toHaveBeenCalled();
});
