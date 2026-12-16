import { fireEvent, render, screen, cleanup } from "@testing-library/react";
import { afterEach, it, expect, vi } from "vitest";
import api from "@/api/axios";
import { ManagerRecovery } from "./ManagerRecovery";
vi.mock("@/api/axios", () => ({ default: { get: vi.fn(), post: vi.fn() } }));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it("requires a fresh lookup before recording a decision, and never verifies uncertainty", async () => {
  vi.mocked(api.get).mockResolvedValue({
    data: { data: { location: 4, payments: 3, variances: 2 } },
  });
  const evidence = {
    revision: "a".repeat(64),
    state: "confirmed",
    invoice: "T-123",
    verifiable: true,
  };
  vi.mocked(api.post)
    .mockResolvedValueOnce({
      data: { data: { state: "payment_uncertain", verifiable: false } },
    })
    .mockResolvedValueOnce({ data: { data: evidence } })
    .mockResolvedValueOnce({
      data: {
        data: {
          ...evidence,
          last: {
            action: "recovery.verify",
            created_at: new Date().toISOString(),
          },
        },
      },
    });
  render(<ManagerRecovery location="4" terminal={3} bn={false} />);
  expect(api.get).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Receipt and payment recovery"));
  expect(await screen.findByText(/Register differences/)).toBeInTheDocument();
  const input = screen.getByLabelText("Receipt reference");
  fireEvent.change(input, { target: { value: "pending" } });
  fireEvent.click(screen.getByText("Check receipt"));
  expect(await screen.findByText(/Payment uncertain/)).toBeInTheDocument();
  expect(screen.queryByText("Record verified outcome")).toBeNull();
  fireEvent.change(input, { target: { value: "T-123" } });
  expect(screen.queryByText("Record escalation")).toBeNull();
  fireEvent.click(screen.getByText("Check receipt"));
  fireEvent.click(await screen.findByText("Record verified outcome"));
  expect(await screen.findByText(/Verification recorded/)).toBeInTheDocument();
  expect(api.post).toHaveBeenLastCalledWith(
    "/sync/recovery",
    expect.objectContaining({
      reference: "T-123",
      decision: "verify",
      revision: evidence.revision,
    }),
  );
});
