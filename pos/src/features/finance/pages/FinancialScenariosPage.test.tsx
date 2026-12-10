import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { expect, it, vi } from "vitest";
import { FinancialScenariosPage } from "./FinancialScenariosPage";
import { listScenarios, previewScenarios, saveScenario, type SavedScenario, type ScenarioAssumptions, type ScenarioPreview, type ScenarioResult } from "../finance.scenario.api";

vi.mock("../finance.scenario.api", async (original) => ({
  ...await original<typeof import("../finance.scenario.api")>(), previewScenarios: vi.fn(), listScenarios: vi.fn(), saveScenario: vi.fn(),
}));
vi.mock("@/features/reports/components/ReportChart", () => ({
  ReportTrendChart: ({ lines }: { lines: { name: string }[] }) => <output aria-label="Chart series">{lines.map((line) => line.name).join(", ")}</output>,
}));

it("compares presets and saved assumptions, shows reserve impact, and saves the custom case", async () => {
  const date = "2026-12-11";
  const neutral: ScenarioAssumptions = { salesChangePercent: 0, collectionShiftDays: 0, settlementDelayDays: 0, movements: [], supplierReschedules: [] };
  const initial: ScenarioResult = {
    key: "baseline", label: "Baseline", assumptions: neutral, basis: "lower_of_recorded_and_available", confidence: { level: "supported", reasons: [] },
    ignored: [], outside: { count: 0, inflow: "0.00", outflow: "0.00" }, additionalCommitments: "0.00",
    shortage: { firstDate: null, firstRecoveryDate: null, minimumBalance: "80.00", minimumDate: date, maxFundingGap: "0.00" },
    reserve: { target: "50.00", currentCoveragePercent: "160.00", currentShortfall: "0.00", cashAboveReserve: "30.00", firstBreachDate: null,
      daysBelowReserve: 0, minimumCoveragePercent: "160.00", maxFundingGap: "0.00" },
    closingCash: "80.00", inflow: "0.00", outflow: "0.00",
    daily: [{ date, opening: "100.00", inflow: "0.00", outflow: "0.00", net: "0.00", closing: "100.00", cashClosing: "80.00", availableClosing: "80.00" }],
    monthly: [{ month: "2026-12", from: date, to: date, opening: "100.00", inflow: "0.00", outflow: "0.00", net: "0.00", closing: "100.00", cashClosing: "80.00", availableClosing: "80.00" }],
  };
  const saved: SavedScenario = { id: 11, name: "Existing plan", currency: "BDT", horizon: "30", assumptions: neutral, createdAt: "2026-12-09T00:00:00Z" };
  const data: ScenarioPreview = { from: date, to: "2027-01-09", origin: "2026-12-10", cutoffAt: "2026-12-10T10:00:00Z", timezone: "Asia/Dhaka",
    currency: "BDT", horizon: "30", recordedOpening: "100.00", availableOpening: "80.00", supplierPayments: [],
    scenarios: [initial, { ...initial, key: "optimistic", label: "Optimistic" }, { ...initial, key: "pessimistic", label: "Pessimistic" }] };
  vi.mocked(listScenarios).mockResolvedValue({ rows: [saved], nextBefore: null });
  vi.mocked(previewScenarios).mockImplementation(async (input) => ({ ...data, scenarios: [...data.scenarios, ...input.custom ? [{
    ...initial, key: "custom", label: "Custom", assumptions: input.custom, closingCash: "20.00", additionalCommitments: "60.00",
    reserve: { ...initial.reserve, firstBreachDate: date, maxFundingGap: "30.00" },
  }] : [], ...input.savedIds.length ? [{ ...initial, key: "saved:11", label: saved.name }] : []] }));
  vi.mocked(saveScenario).mockImplementation(async ({ name, assumptions }) => ({ ...saved, id: 12, name, assumptions }));
  render(<MemoryRouter><QueryClientProvider client={new QueryClient()}><FinancialScenariosPage /></QueryClientProvider></MemoryRouter>);

  expect(await screen.findByRole("columnheader", { name: "Optimistic" })).toBeVisible();
  expect(screen.getByRole("columnheader", { name: "Pessimistic" })).toBeVisible();
  fireEvent.click(await screen.findByRole("checkbox", { name: /existing plan/i }));
  fireEvent.click(screen.getByRole("button", { name: "Add cash movement" }));
  fireEvent.change(screen.getByLabelText("Amount (BDT)"), { target: { value: "60.00" } });
  fireEvent.click(screen.getByRole("button", { name: "Compare scenarios" }));
  expect(await screen.findByRole("columnheader", { name: "Custom" })).toBeVisible();
  expect(screen.getByRole("columnheader", { name: "Existing plan" })).toBeVisible();
  const closing = screen.getByRole("row", { name: /^Closing liquidity balance BDT/ });
  expect(within(closing).getByText("BDT 20.00")).toBeVisible();
  expect(screen.getByRole("row", { name: /Maximum funding gap to reserve/ })).toHaveTextContent("BDT 30.00");
  expect(previewScenarios).toHaveBeenLastCalledWith({ horizon: "30", currency: "BDT", savedIds: [11],
    custom: { ...neutral, movements: [{ kind: "equipment", date, amount: "60.00", note: "" }] } });

  fireEvent.click(screen.getByRole("button", { name: "Available cash and reserve" }));
  expect(screen.getByLabelText("Chart series")).toHaveTextContent("Reserve target");
  fireEvent.change(screen.getByLabelText("Scenario name"), { target: { value: "Equipment case" } });
  fireEvent.click(screen.getByRole("button", { name: "Save compared scenario" }));
  await waitFor(() => expect(saveScenario).toHaveBeenCalledWith(expect.objectContaining({ name: "Equipment case", currency: "BDT", requestId: expect.any(String) }), expect.anything()));
  expect(await screen.findByText("Scenario saved.")).toBeVisible();
});
