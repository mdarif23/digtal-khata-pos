import { cleanup, render, screen, within } from "@testing-library/react";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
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

afterEach(() => {
  cleanup();
  useOfflineStore.setState({ history: [], log: [], connection: null, checkedAt: null, pendingCount: 0 });
  useSessionStore.getState().clearSession();
});

it.each([
  ["en", "Cloud online", "Synchronization status"],
  ["bn", "ক্লাউড সচল", "সিঙ্কের অবস্থা"],
])("starts the %s accessible name with the visible connection state and queue count", async (lng, state, label) => {
  const i18n = createInstance();
  await i18n.init({ lng, resources: {} });
  useOfflineStore.setState({
    checkedAt: Date.now(), pendingCount: 2,
    connection: {
      store: false, ready: true, sweep: null, expires: null, bridge: null, pending: 0,
      disputed: 0, shiftError: false, business: 1, user: 1, location: 1,
    },
  });
  render(<I18nextProvider i18n={i18n}><SyncStatusIndicator /></I18nextProvider>);
  expect(screen.getByRole("button")).toHaveAccessibleName([state, "Pending sync: 2", label].join(" "));
});

it("keeps incomplete historical receipts visible without treating an unknown amount as zero", async () => {
  // Opening history also fetches conflicts. An unhandled request can reach
  // a running dev API and expire the next test's manager session.
  server.use(http.get("*/api/offline/conflicts", () => HttpResponse.json({ data: [] })));
  useSessionStore.setState({permissions:[]});
  useOfflineStore.setState({history:[{
    clientSaleId:"older-entry",status:"failed",payload:{},recordedAt:new Date().toISOString(),
    syncedAt:null,invoiceNumber:null,attempts:1,lastError:"Needs review",
  } as unknown as import("../../../offline/db").OutboxEntry],log:[]});
  const user=userEvent.setup();
  render(<SyncStatusIndicator/>);
  await user.click(screen.getByRole("button",{name: /Synchronization status$/}));
  const dialog=within(await screen.findByRole("dialog"));
  expect(dialog.getByText("Check original receipt · amount unavailable")).toBeInTheDocument();
  expect(dialog.getByText("older-entry")).toBeInTheDocument();
});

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
  await user.click(screen.getByRole("button", { name: /Synchronization status$/ }));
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

it("waits for booked COD and confirms the exact cash settlement after refresh", async () => {
  useSessionStore.setState({ permissions: ["pos_terminal.manage"] });
  useOfflineStore.setState({ history: [], log: [] });
  let paid = false;
  let decision: unknown;
  server.use(
    http.get("*/api/offline/conflicts", () => HttpResponse.json({ data: [{
      ...conflicts[0], status: "awaiting_fee_settlement",
      payload: { ...conflicts[0]!.payload, approval: { approvedFee: 35 } },
    }] })),
    http.get("*/api/offline/conflicts/11/settlement", () => HttpResponse.json({ data: paid
      ? { kind: "cash_refund", amount: 5, waitingFor: null }
      : { kind: "none", amount: 0, waitingFor: "Record the original Steadfast COD first." },
    })),
    http.post("*/api/offline/conflicts/11/resolve", async ({ request }) => {
      decision = await request.json();
      return HttpResponse.json({ data: { status: "resolved_applied" } });
    }),
  );
  const user = userEvent.setup();
  render(<SyncStatusIndicator />);
  await user.click(screen.getByRole("button", { name: /Synchronization status$/ }));
  await screen.findByText("Record the original Steadfast COD first.");
  expect(screen.queryByRole("button", { name: "Confirm cash refunded" })).not.toBeInTheDocument();
  paid = true;
  await user.click(screen.getByRole("button", { name: "Refresh settlement" }));
  await screen.findByText("Cash to refund ৳5.00");
  await user.click(screen.getByRole("button", { name: "Confirm cash refunded" }));
  expect(decision).toMatchObject({ action: "settle_adjustment", settlement: { kind: "cash_refund", amount: 5 } });
});
