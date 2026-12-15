import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { StoreExceptions } from "./StoreOperations";

const state = vi.hoisted(() => ({ review: false, post: vi.fn() }));
vi.mock("@/auth/sessionStore", () => ({ useSessionStore: () => 5 }));
vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({ hasPermission: (key: string) => key === "orders.mark_paid" || state.review }),
}));
vi.mock("@/api/axios", () => ({
  default: {
    get: async () => ({
      data: { data: [{ id: 3, invoice: "INV3", kind: "capture_review", total: "100" }] },
    }),
    post: state.post,
  },
}));

function show(review: boolean) {
  state.review = review;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <StoreExceptions />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

it("keeps capture resolution hidden without return permission", async () => {
  show(false);
  expect(await screen.findByText("Captured after release")).toBeVisible();
  expect(screen.queryByText("Review")).toBeNull();
});

it("requires evidence before recording an external refund", async () => {
  show(true);
  const user = userEvent.setup();
  await user.click(await screen.findByText("Review"));
  const submit = screen.getByText("Record verified external refund");
  expect(submit).toBeDisabled();
  await user.type(screen.getByLabelText("Review note or refund receipt"), "Receipt 77");
  await user.click(submit);
  await waitFor(() =>
    expect(state.post).toHaveBeenCalledWith("/businesses/5/orders/3/exceptions", {
      kind: "capture_review",
      action: "refund_verified",
      note: "Receipt 77",
    }),
  );
  expect(state.post).toHaveBeenCalledTimes(1);
});
