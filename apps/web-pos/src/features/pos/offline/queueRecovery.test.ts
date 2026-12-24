// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";
import { assertRestoreReady, exportUnsyncedSales } from "../public/backup.js";
import { compareProtectedQueue, exportProtectedQueue } from "../public/counter-recovery.js";
import { destination } from "./continuity.js";
import { legacyPendingCount, listOutbox, registerScope, type OutboxEntry } from "./db.js";

vi.mock("./db.js", () => ({
  listOutbox: vi.fn(), registerScope: vi.fn(), legacyPendingCount: vi.fn(),
}));
vi.mock("./continuity.js", () => ({ destination: vi.fn() }));
vi.mock("./offlineStore.js", () => ({ useOfflineStore: vi.fn() }));
vi.mock("./resume.js", () => ({ prepareResume: vi.fn() }));

const scope = "outbox:1:2:l3:t4";
const target = "https://counter.test/api";
const pending: OutboxEntry = {
  scope, destination: target, clientSaleId: "original", status: "pending",
  payload: { amount: 12 }, attempts: 0, invoiceNumber: null, syncedAt: null,
  recordedAt: "2026-11-05T10:00:05.000Z", lastError: null,
  summary: { total: 12, itemCount: 1, customerName: null },
};
const failed: OutboxEntry = { ...pending, status: "failed", clientSaleId: "retry" };
const settled: OutboxEntry = { ...pending, status: "synced", clientSaleId: "settled" };

beforeEach(() => {
  vi.mocked(destination).mockReturnValue(target);
  vi.mocked(registerScope).mockReturnValue(scope);
  vi.mocked(legacyPendingCount).mockResolvedValue(0);
  vi.mocked(listOutbox).mockResolvedValue([]);
});

it("exports pending and failed records as the original JSON array for this counter only", async () => {
  vi.mocked(listOutbox).mockResolvedValue([
    settled, pending, { ...pending, destination: "https://other.test" },
    { ...pending, scope: "outbox:1:8:l3:t4" }, failed, { ...pending, destination: "" },
  ]);
  const file = await exportUnsyncedSales();
  expect(file?.type).toBe("application/json");
  expect(await file?.text()).toBe(JSON.stringify([pending, failed], null, 2));
  vi.mocked(listOutbox).mockResolvedValue([settled]);
  expect(await exportUnsyncedSales()).toBeNull();
});

it("rechecks pending, rejected and unassigned legacy work before restore", async () => {
  for (const entry of [pending, failed]) {
    vi.mocked(listOutbox).mockResolvedValueOnce([entry]);
    await expect(assertRestoreReady()).rejects.toThrow("unsynced");
  }
  vi.mocked(legacyPendingCount).mockResolvedValueOnce(1);
  await expect(assertRestoreReady()).rejects.toThrow("unsynced");
  vi.mocked(listOutbox).mockResolvedValueOnce([settled]);
  await expect(assertRestoreReady()).resolves.toBeUndefined();
});

it("refuses restore or export after a read failure or a register or destination switch", async () => {
  for (const operation of [assertRestoreReady, exportUnsyncedSales]) {
    vi.mocked(listOutbox).mockRejectedValueOnce(Error("IndexedDB unavailable"));
    await expect(operation()).rejects.toThrow("IndexedDB unavailable");
    vi.mocked(registerScope).mockReturnValueOnce("outbox:8:7:l6:t5");
    await expect(operation()).rejects.toThrow("counter changed");
    vi.mocked(destination).mockReturnValueOnce("https://other.test");
    await expect(operation()).rejects.toThrow("counter changed");
  }
  vi.mocked(legacyPendingCount).mockRejectedValueOnce(Error("Legacy records unreadable"));
  await expect(assertRestoreReady()).rejects.toThrow("Legacy records unreadable");
});

it("compares a protected copy without returning queue contents or importing records", async () => {
  const phrase = "synthetic-test-phrase";
  vi.mocked(listOutbox).mockResolvedValueOnce([pending, settled, failed]);
  const bytes = await exportProtectedQueue(phrase);
  const file = new Blob([bytes]);
  vi.mocked(listOutbox).mockResolvedValueOnce([pending]);
  expect(await compareProtectedQueue(file, phrase)).toEqual({
    matched: 1, missing: ["retry"], conflicts: [],
  });
  vi.mocked(listOutbox).mockResolvedValueOnce([{ ...failed, destination: "https://other.test" }]);
  await expect(exportProtectedQueue(phrase)).rejects.toThrow("scope");
});
