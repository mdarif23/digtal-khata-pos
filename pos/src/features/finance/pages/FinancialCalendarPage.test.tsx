import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { expect, it, vi } from "vitest";
import { getCalendar, updateCalendarDate, type CalendarEvent } from "../finance.calendar.api";
import { FinancialCalendarPage } from "./FinancialCalendarPage";

vi.mock("../finance.calendar.api", async (original) => ({
  ...await original<typeof import("../finance.calendar.api")>(),
  getCalendar: vi.fn(),
  updateCalendarDate: vi.fn(),
}));
vi.mock("@/hooks/usePermissions", () => ({ usePermissions: () => ({ hasPermission: () => true }) }));

it("keeps undated open amounts visible and saves a schedule with an evidence reference", async () => {
  const event: CalendarEvent = {
    id: "receivable:12", kind: "receivable", sourceId: 12, reference: "INV-12",
    title: "Customer collection", dueDate: null, locationId: 1, paymentAccountId: null,
    currency: "BDT", total: "100.00", applied: "25.00", remaining: "75.00",
    direction: "in", status: "partial", confidence: "confirmed", source: "sale", overdue: false,
  };
  vi.mocked(getCalendar).mockResolvedValue({
    today: "2026-12-10", range: { from: "2026-12-01", to: "2026-12-31" },
    dated: [], earlier: [], undated: [event], counts: { dated: 0, earlier: 0, undated: 1 },
    accounts: [], locations: [{ id: 1, name: "Main Store" }], showSettlements: true, showPayroll: true, canOpenPayroll: true,
    editable: { receivable: true, payroll: true, settlement: true, recurrence: true },
  });
  vi.mocked(updateCalendarDate).mockResolvedValue();
  render(<MemoryRouter><QueryClientProvider client={new QueryClient()}><FinancialCalendarPage /></QueryClientProvider></MemoryRouter>);
  expect(await screen.findByText("Open obligations without a date")).toBeVisible();
  expect(screen.getByText("Partially reconciled")).toBeVisible();
  expect(screen.getByRole("link", { name: "INV-12" })).toHaveAttribute("href","/due-management?q=INV-12");
  fireEvent.click(screen.getByRole("button", { name: "Set date" }));
  const dialog = within(await screen.findByRole("dialog"));
  fireEvent.change(dialog.getByLabelText("Expected date"), { target: { value: "2026-12-14" } });
  fireEvent.change(dialog.getByLabelText("Evidence reference"), { target: { value: "Agreed invoice terms" } });
  fireEvent.click(dialog.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(updateCalendarDate).toHaveBeenCalledWith(event,"2026-12-14","Agreed invoice terms"));
});

it("opens the calendar day linked from a cash risk event", async () => {
  const date = "2026-12-14";
  vi.mocked(getCalendar).mockResolvedValue({
    today: "2026-12-10", range: { from: date, to: date }, dated: [], earlier: [], undated: [],
    counts: { dated: 0, earlier: 0, undated: 0 }, accounts: [], locations: [], showSettlements: true, showPayroll: true, canOpenPayroll: true,
    editable: { receivable: true, payroll: true, settlement: true, recurrence: true },
  });
  render(<MemoryRouter initialEntries={[`/finance/calendar?date=${date}`]}>
    <QueryClientProvider client={new QueryClient()}><FinancialCalendarPage /></QueryClientProvider>
  </MemoryRouter>);
  expect(await screen.findByText(date)).toBeVisible();
  expect(screen.getByRole("button", { name: "day" })).toHaveAttribute("aria-pressed", "true");
  expect(getCalendar).toHaveBeenLastCalledWith({ from: date, to: date });
});
