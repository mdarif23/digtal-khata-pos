import { afterEach, expect, it, vi } from "vitest";
import { exportToCsv } from "../public/csv-export";
import { csvCell, getPeriodDateRange } from "./reportUtils";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("neutralizes text formulas and preserves number cells, quoted text, and blanks", () => {
  for (const value of ["=1+1", "\t@formula", "\r\n\uFEFF+2", "\u00A0＝1+1", "-SUM(1)"]) {
    expect(csvCell(value)).toBe(`"'${value}"`);
  }
  expect(csvCell(-12)).toBe('"-12"');
  expect(csvCell('Tea, "large"')).toBe('"Tea, ""large"""');
  expect(csvCell(null)).toBe('""');
});

it("uses inclusive local calendar days for rolling and prior-month filters", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2024, 2, 1, 0, 15));
  expect(getPeriodDateRange("7d")).toEqual({ startDate: "2024-02-24", endDate: "2024-03-01" });
  expect(getPeriodDateRange("last_month")).toEqual({ startDate: "2024-02-01", endDate: "2024-02-29" });
  expect(getPeriodDateRange("this_year")).toEqual({ startDate: "2024-01-01", endDate: "2024-03-01" });
});

it("exports a dated Unicode CSV, escapes formula text and releases the download URL", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout"] });
  vi.setSystemTime(new Date(2026, 10, 14, 12));
  const createObjectURL = vi.fn((_file: Blob) => "blob:report");
  const revokeObjectURL = vi.fn();
  vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  exportToCsv("sales", ["Name", "Amount"], [["চা", 12.5], ["=1+1", -2]]);
  expect(click).toHaveBeenCalledOnce();
  expect(click.mock.contexts[0]).toMatchObject({ href: "blob:report", download: "sales-2026-11-14.csv" });
  expect(revokeObjectURL).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1000);
  expect(revokeObjectURL).toHaveBeenCalledWith("blob:report");
  vi.useRealTimers();
  const bytes = await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(createObjectURL.mock.calls[0]![0]);
  });
  expect(new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes)).toBe(
    '\uFEFF"Name","Amount"\r\n"চা","12.5"\r\n"\'=1+1","-2"'
  );
});
