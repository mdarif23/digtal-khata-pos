import { afterEach, beforeEach, expect, it, vi } from "vitest";
import api from "@/api/axios";
import { currentTerminalId } from "@/auth/terminalBinding";
import { sendPrintJob, setPrintRoute, usesLabelPrinter, usesReceiptPrinter } from "./printing";

vi.mock("@/api/axios", () => ({ default: { post: vi.fn(), get: vi.fn() } }));
vi.mock("@/auth/terminalBinding", () => ({ currentTerminalId: vi.fn() }));

const job = { type: "print_receipt", saleId: 52, bitmap: "AA==", automatic: true } as const;
function response(status: string, fields = {}) {
  return { data: { data: { id: 8, terminalId: 3, type: job.type, saleId: 52, status, ...fields } } };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(currentTerminalId).mockReturnValue(3);
});
afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
  localStorage.clear();
});

it("keeps the receipt and label routes separate and scoped to the bound counter", () => {
  setPrintRoute("label");
  expect([usesLabelPrinter(), usesReceiptPrinter()]).toEqual([true, false]);
  setPrintRoute("receipt");
  expect([usesLabelPrinter(), usesReceiptPrinter()]).toEqual([false, true]);
  setPrintRoute("both");
  expect([usesLabelPrinter(), usesReceiptPrinter()]).toEqual([true, true]);
  vi.mocked(currentTerminalId).mockReturnValue(4);
  expect([usesLabelPrinter(), usesReceiptPrinter()]).toEqual([false, false]);
});

it("posts once and polls the original job with cancellable requests", async () => {
  vi.mocked(api.post).mockResolvedValue(response("pending"));
  vi.mocked(api.get).mockResolvedValueOnce(response("executing")).mockResolvedValueOnce(response("completed"));
  const result = sendPrintJob(job);
  await vi.advanceTimersByTimeAsync(1100);
  await expect(result).resolves.toBeUndefined();
  expect(api.post).toHaveBeenCalledExactlyOnceWith("/hardware/print",
    expect.objectContaining({ ...job, terminalId: 3, requestId: expect.any(String) }), { signal: expect.any(AbortSignal) });
  expect(api.get).toHaveBeenCalledTimes(2);
  expect(api.get).toHaveBeenCalledWith("/hardware/print/8", { signal: expect.any(AbortSignal) });
});

it.each(["submit", "poll"])("cancels a stalled %s even if the clock moves backwards", async step => {
  vi.mocked(api.post).mockResolvedValue(response("pending"));
  const stalled = step === "submit" ? vi.mocked(api.post) : vi.mocked(api.get);
  stalled.mockReturnValueOnce(new Promise(() => {}));
  const rejection = expect(sendPrintJob(job)).rejects.toThrow(/uncertain/);
  await vi.advanceTimersByTimeAsync(1000);
  vi.setSystemTime(new Date("2000-01-01"));
  await vi.advanceTimersByTimeAsync(21000);
  await rejection;
  const config = stalled.mock.calls[0]!.at(-1) as { signal: AbortSignal };
  expect(config.signal.aborted).toBe(true);
  expect(api.post).toHaveBeenCalledTimes(1);
});

it.each(["failed", "expired", "unknown_outcome"])("stops on %s without dispatching a copy", async status => {
  vi.mocked(api.post).mockResolvedValue(response(status));
  await expect(sendPrintJob(job)).rejects.toThrow(/failed|expired|uncertain/);
  expect(api.post).toHaveBeenCalledTimes(1);
  expect(api.get).not.toHaveBeenCalled();
});

it.each([{ id: 0 }, { saleId: 42 }, { terminalId: 4 }, { type: "print_label" }])(
  "rejects a mismatched completion %o", async fields => {
    vi.mocked(api.post).mockResolvedValue(response("completed", fields));
    await expect(sendPrintJob(job)).rejects.toThrow(/Unexpected/);
  },
);

it("stops on terminal change without sending or polling on the new counter", async () => {
  await expect(sendPrintJob(job, 4)).rejects.toThrow(/terminal changed/);
  expect(api.post).not.toHaveBeenCalled();
  vi.mocked(api.post).mockResolvedValue(response("pending"));
  const rejection = expect(sendPrintJob(job)).rejects.toThrow(/uncertain/);
  vi.mocked(currentTerminalId).mockReturnValue(4);
  await vi.advanceTimersByTimeAsync(550);
  await rejection;
  expect(api.get).not.toHaveBeenCalled();
});

it.each(["submit", "poll", "deadline"])("never resubmits when the %s fails", async failure => {
  vi.mocked(api.post).mockResolvedValue(response("pending"));
  vi.mocked(api.get).mockResolvedValue(response("executing"));
  if (failure === "submit") vi.mocked(api.post).mockRejectedValueOnce(new Error("offline"));
  if (failure === "poll") vi.mocked(api.get).mockRejectedValueOnce(new Error("offline"));
  const rejection = expect(sendPrintJob(job)).rejects.toThrow(/uncertain/);
  await vi.advanceTimersByTimeAsync(22000);
  await rejection;
  expect(api.post).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});
