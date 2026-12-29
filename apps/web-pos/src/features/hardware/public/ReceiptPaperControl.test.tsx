import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import api from "@/api/axios";
import { currentTerminalId } from "@/auth/terminalBinding";
import { ReceiptPaperControl } from "./receipt-paper";
import { paperPaused, sendPrintJob, setPaperPaused, setPrintRoute } from "./printing";

vi.mock("@/api/axios", () => ({ default: { post: vi.fn(), get: vi.fn() } }));
vi.mock("@/auth/terminalBinding", () => ({ currentTerminalId: vi.fn() }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ i18n: { language: "en" } }) }));

const receipt = { type: "print_receipt", bitmap: "AA==", saleId: 42, automatic: true } as const;
const result = (status: string, queue: string, overrides = {}) => ({
  data: { data: { status, id: 81, terminalId: 3, type: receipt.type, saleId: 42, result: { queue }, ...overrides } },
});

beforeEach(() => {
  vi.mocked(currentTerminalId).mockReturnValue(3);
  setPrintRoute("both");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  vi.resetAllMocks();
});

it("keeps the sale screen available if the browser denies storage", () => {
  // Some Node versions use the test setup's in-memory Storage implementation.
  vi.spyOn(Object.hasOwn(localStorage, "getItem") ? localStorage : Object.getPrototypeOf(localStorage), "getItem")
    .mockImplementation(() => { throw new Error("storage denied"); });
  render(<ReceiptPaperControl />);
  expect(screen.getByRole("alert").textContent).toContain("browser storage");
  expect(api.post).not.toHaveBeenCalled();
});

it("pauses receipt requests after a matched paper fault and resumes only by explicit choice", async () => {
  vi.mocked(api.post).mockResolvedValueOnce(result("failed", "paper_out"));
  render(<ReceiptPaperControl />);
  await act(async () => { await expect(sendPrintJob(receipt)).rejects.toThrow(/Reload the roll/); });
  expect(screen.getByRole("alert").textContent).toContain("Receipts paused");
  await expect(sendPrintJob(receipt)).rejects.toThrow(/paused/);
  await expect(sendPrintJob({ ...receipt, automatic: false })).rejects.toThrow(/paused/);
  fireEvent.click(screen.getByRole("button", { name: /Resume receipts/ }));
  expect(api.post).toHaveBeenCalledTimes(1);
  expect(paperPaused(3)).toBe(false);
  expect(api.get).not.toHaveBeenCalled();
});

it("allows a cashier to pause without a sensor, across reloads and only for the same receipt route", async () => {
  const first = render(<ReceiptPaperControl />);
  fireEvent.click(screen.getByRole("button", { name: "Pause receipt printing" }));
  first.unmount();
  render(<ReceiptPaperControl />);
  expect(screen.getByRole("alert")).toBeTruthy();
  expect(paperPaused(4)).toBe(false);
  vi.mocked(api.post).mockResolvedValueOnce(result("completed", "", { type: "print_label", saleId: null }));
  await sendPrintJob({ type: "print_label", bitmap: "AA==", copies: 1 });
  expect(api.post).toHaveBeenCalledTimes(1);
  act(() => setPrintRoute("browser"));
  expect(screen.queryByRole("button")).toBeNull();
});

it("updates other tabs on a storage change and never prints on resume", () => {
  setPaperPaused(3, true);
  render(<ReceiptPaperControl />);
  localStorage.removeItem("ezpos.paperPaused.3");
  fireEvent(window, new Event("storage"));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(api.post).not.toHaveBeenCalled();
});

it("does not pause for another terminal, ambiguous replies, a label fault or unknown driver text", async () => {
  vi.mocked(api.post)
    .mockResolvedValueOnce(result("failed", "paper_out", { terminalId: 7 }))
    .mockResolvedValueOnce(result("unknown_outcome", "paper_out"))
    .mockResolvedValueOnce(result("failed", "paper_out", { type: "print_label", saleId: null }))
    .mockResolvedValueOnce(result("failed", "bad driver data"));
  await expect(sendPrintJob(receipt)).rejects.toThrow(/Unexpected/);
  await expect(sendPrintJob(receipt)).rejects.toThrow(/uncertain/);
  await expect(sendPrintJob({ type: "print_label", bitmap: "AA==", copies: 1 })).rejects.toThrow(/Out of paper/);
  await expect(sendPrintJob(receipt)).rejects.toThrow(/Print job failed/);
  expect(paperPaused(3)).toBe(false);
});

it("localizes a reported paper jam and never repeats payment or printing", async () => {
  localStorage.setItem("ezpos.lang", "bn");
  vi.mocked(api.post).mockResolvedValueOnce(result("failed", "jammed"));
  await expect(sendPrintJob(receipt)).rejects.toThrow(/আটকে/);
  expect(api.post).toHaveBeenCalledTimes(1);
});
