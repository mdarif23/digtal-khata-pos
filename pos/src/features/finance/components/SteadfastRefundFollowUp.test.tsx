import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { expect, it, vi } from "vitest";
import { server } from "@/test/msw/server";
import { SteadfastRefundFollowUp } from "./SteadfastRefundFollowUp";

it("edits a personal follow-up through the assigned staff endpoint", async () => {
  const endpoint = "*/api/finance/steadfast-cod-refunds/my-follow-ups/18";
  const initial = {
    version: 3, outstanding: true, assigneeUserId: 4, assigneeName: "Assigned staff",
    nextFollowUpDate: "2026-12-08", completedAt: null, notes: [], nextNoteCursor: null,
  };
  const saved = vi.fn();
  server.use(
    http.get(endpoint, () => HttpResponse.json(initial)),
    http.patch(endpoint, async ({ request }) => {
      saved(await request.json());
      return HttpResponse.json({ ...initial, version: 4, nextFollowUpDate: "2026-12-10" });
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={client}>
      <SteadfastRefundFollowUp lineId={18} reference="1234" assignedOnly />
    </QueryClientProvider>,
  );
  await user.click(screen.getByRole("button", { name: "Follow-up for consignment 1234" }));
  const date = await screen.findByLabelText("Next follow-up");
  expect(screen.queryByLabelText("Assigned to")).not.toBeInTheDocument();
  fireEvent.change(date, { target: { value: "2026-12-10" } });
  await user.type(screen.getByLabelText("Add follow-up note"), "Customer asked for a callback.");
  await user.click(screen.getByRole("button", { name: "Save follow-up" }));
  await waitFor(() => expect(saved).toHaveBeenCalledExactlyOnceWith({
    version: 3, nextFollowUpDate: "2026-12-10", note: "Customer asked for a callback.",
  }));
});

it("completes the follow-up with its note through the personal endpoint", async () => {
  const endpoint = "*/api/finance/steadfast-cod-refunds/my-follow-ups/18";
  const initial = {
    version: 3, outstanding: true, assigneeUserId: 4, assigneeName: "Assigned staff",
    nextFollowUpDate: "2026-12-08", completedAt: null, notes: [], nextNoteCursor: null,
  };
  const completed = vi.fn();
  server.use(
    http.get(endpoint, () => HttpResponse.json(initial)),
    http.post(`${endpoint}/complete`, async ({ request }) => {
      completed(await request.json());
      return HttpResponse.json({ ...initial, version: 4, nextFollowUpDate: null, completedAt: "2026-12-08T05:00:00Z" });
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const user = userEvent.setup();
  render(<QueryClientProvider client={client}>
    <SteadfastRefundFollowUp lineId={18} reference="1234" assignedOnly />
  </QueryClientProvider>);
  await user.click(screen.getByRole("button", { name: "Follow-up for consignment 1234" }));
  await user.type(await screen.findByLabelText("Add follow-up note"), "Customer contacted.");
  await user.click(screen.getByRole("button", { name: "Mark follow-up complete" }));
  await waitFor(() => expect(completed).toHaveBeenCalledExactlyOnceWith({ version: 3, note: "Customer contacted." }));
});
