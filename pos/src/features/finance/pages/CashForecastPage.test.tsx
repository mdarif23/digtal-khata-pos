import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { expect, it, vi } from "vitest";
import { CashForecastPage } from "./CashForecastPage";
import { compareForecastSnapshot, fetchCashForecast, fetchForecastSnapshot, fetchForecastSnapshots, saveForecastSnapshot, type CashForecast } from "../finance.forecast.api";

vi.mock("../finance.forecast.api",async (original) => ({
  ...await original<typeof import("../finance.forecast.api")>(),
  fetchCashForecast: vi.fn(), fetchForecastSnapshots: vi.fn(), saveForecastSnapshot: vi.fn(),
  compareForecastSnapshot: vi.fn(), fetchForecastSnapshot: vi.fn(),
}));
vi.mock("@/features/reports/components/ReportChart", () => ({ ReportTrendChart: () => null }));

it("shows forecast confidence, switches to monthly balances and opens the saved snapshot", async () => {
  const money = { opening:"100.00",inflow:"40.00",outflow:"20.00",net:"20.00",closing:"120.00" };
  const forecast: CashForecast = {
    modelVersion:"cash-flow-v1",cutoffAt:"2026-12-10T10:00:00Z",origin:"2026-12-10",timezone:"Asia/Dhaka",
    currency:"BDT",horizon:"30",from:"2026-12-11",to:"2026-12-31",opening:"100.00",
    daily:[{ ...money,date:"2026-12-11" }],
    monthly:[{ ...money,month:"2026-12",from:"2026-12-11",to:"2026-12-31" }],
    events:[],excluded:[],assumptions:[],
    confidence:{ level:"limited",reasons:["Some open obligations lack a date."],historyDays:14,activeSalesDays:2,
      collections:{ samples:1,medianDays:null },supplierPayments:{ samples:0,medianDays:null } },
  };
  vi.mocked(fetchCashForecast).mockResolvedValue(forecast);
  vi.mocked(fetchForecastSnapshots).mockResolvedValue([]);
  const snapshot = { id:14,cutoffAt:forecast.cutoffAt,originDate:forecast.origin,
    horizon:forecast.horizon,modelVersion:forecast.modelVersion,forecast };
  vi.mocked(saveForecastSnapshot).mockResolvedValue(snapshot);
  vi.mocked(fetchForecastSnapshot).mockResolvedValue(snapshot);
  vi.mocked(compareForecastSnapshot).mockResolvedValue({ status:"pending",rows:[],metrics:null });
  render(<MemoryRouter><QueryClientProvider client={new QueryClient()}><CashForecastPage /></QueryClientProvider></MemoryRouter>);
  expect(await screen.findByText("Some open obligations lack a date.")).toBeVisible();
  fireEvent.click(screen.getByRole("button",{ name:/monthly/i }));
  expect(screen.getAllByText("2026-12-11 – 2026-12-31")).toHaveLength(1);
  fireEvent.click(screen.getByRole("button",{ name:"Generate and save snapshot" }));
  await waitFor(() => expect(saveForecastSnapshot).toHaveBeenCalledWith("30",expect.any(String)));
  expect(await screen.findByText("Actuals appear after the first forecast day closes.")).toBeVisible();
  expect(compareForecastSnapshot).toHaveBeenCalledWith(14);
});
