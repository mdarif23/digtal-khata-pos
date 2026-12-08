import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { afterEach, expect, it } from "vitest";
import { useSessionStore } from "@/auth/sessionStore.js";
import { useOfflineStore } from "../../../offline/offlineStore.js";
import { server } from "@/test/msw/server.js";
import { SyncStatusIndicator } from "../SyncStatus.js";

const conflicts = [
  {
    id: 11,
    reason: "delivery_fee_mismatch",
    status: "open",
    message: "The current delivery fee is ৳55.00.",
    payload: { recordedFee: 40, currentFee: 55 },
  },
  {
    id: 12,
    reason: "delivery_fee_mismatch",
    status: "open",
    message: "The delivery zone is no longer available.",
    payload: { recordedFee: 40, currentFee: null },
  },
];

afterEach(() => useSessionStore.getState().clearSession());

it("lets managers approve an amount or keep the original fee in sync review", async () => {
  useSessionStore.setState({ permissions: ["pos_terminal.manage"] });
  useOfflineStore.setState({ history: [], log: [] });
  const decisions: unknown[] = [];
  server.use(
    http.get("*/api/offline/conflicts", () => HttpResponse.json({ data: conflicts })),
    http.post("*/api/offline/conflicts/:id/resolve", async ({ request, params }) => {
      decisions.push({ ...await request.json() as object, id: params.id });
      return HttpResponse.json({ data: { id: params.id } });
    }),
  );
  const user = userEvent.setup();
  render(<SyncStatusIndicator />);
  await user.click(screen.getByRole("button", { name: "Synchronization status" }));
  const dialog = within(await screen.findByRole("dialog"));
  await dialog.findByText("The current delivery fee is ৳55.00.");
  const [fee] = dialog.getAllByLabelText("Approved delivery fee (৳)");
  expect(fee).toHaveValue("55");
  await user.clear(fee!);
  await user.type(fee!, "50.25");
  await user.type(dialog.getAllByLabelText("Decision note (optional)")[0]!, "Confirmed with customer");
  await user.click(dialog.getAllByRole("button", { name: "Approve adjustment" })[0]!);
  await dialog.findByText("Conflicts needing review (1)");
  expect(dialog.getByRole("button", { name: "Approve adjustment" })).toBeDisabled();
  await user.click(dialog.getByRole("button", { name: "Keep original fee" }));
  expect(decisions).toEqual([
    { id: "11", action: "approve_adjustment", approvedFee: 50.25, reason: "Confirmed with customer" },
    { id: "12", action: "keep_original", reason: "" },
  ]);
});
