import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Contract tests for the offline outbox → /api/offline/sync replay.
 *
 * The offline op surface wraps each op's domain payload — a sale op must
 * arrive as { sale: CreateSalePayload } (the same shape the LAN sync agent
 * pushes). A1-001: the browser outbox used to send the bare payload and
 * EVERY offline sale failed at sync with "sale.create requires a sale
 * payload." — these tests pin the wrapped contract.
 */

const { postMock } = vi.hoisted(() => ({ postMock: vi.fn() }));

vi.mock("../../../api/axios.js", () => ({
  default: { post: postMock },
  bootstrapSession: async () => undefined,
}));

vi.mock("./sender.js", () => ({
  withSender: (_scope: string, send: (owns: () => Promise<boolean>) => Promise<unknown>) => send(async () => true),
}));

vi.mock("./db.js", () => {
  const map = new Map<string, unknown>();
  const log: unknown[] = [];
  return {
    STORE_CART: "cart",
    STORE_PRODUCTS: "products",
    idbGet: vi.fn(),
    idbPut: vi.fn(),
    registerScope: vi.fn(() => "outbox:1:2:l3:t4"),
    requestPersistentStorage: async () => undefined,
    putOutboxEntry: async (entry: { clientSaleId: string }) => {
      map.set(entry.clientSaleId, entry);
    },
    getOutboxEntry: async (id: string) => map.get(id),
    legacyPendingCount: async () => 0,
    listOutbox: async () => [...map.values()],
    appendSyncLog: async (entry: unknown) => {
      log.push(entry);
    },
    readSyncLog: async () => log,
    __map: map,
  };
});

vi.mock("../stores/useSalesStore.js", () => ({
  refreshStockAfterTransaction: vi.fn(async () => undefined),
}));

import {checkOfflineReady,destination} from "./continuity";
import { useOfflineStore } from "./offlineStore.js";
import * as db from "./db.js";
import type { OutboxEntry } from "./db.js";

const outboxMap = (db as unknown as { __map: Map<string, OutboxEntry> }).__map;

// Minimal bare CreateSalePayload — only the fields the outbox touches.
const bareSalePayload = {
  idempotencyKey: "0f6b3f2e-5b2c-4f8a-9c1d-2e3f4a5b6c7d",
  items: [{ variantId: 12, quantity: 2, unitPrice: "45.00" }],
  payments: [{ method: "cash", amount: "90.00", tendered: "90.00" }],
};

function seedEntry(
  overrides: Partial<OutboxEntry> = {},
): OutboxEntry {
  const entry: OutboxEntry = {
    scope: "outbox:1:2:l3:t4",destination:destination(),
    clientSaleId: "offline-entry-1",
    status: "pending",
    payload: bareSalePayload,
    invoiceNumber: null,
    recordedAt: new Date().toISOString(),
    syncedAt: null,
    attempts: 0,
    lastError: null,
    offlineOrigin: true,
    kind: "sale",
    summary: { total: 90, itemCount: 1, customerName: null },
    ...overrides,
  };
  outboxMap.set(entry.clientSaleId, entry);
  return entry;
}

function appliedResult(opId: string) {
  return {
    data: { data: { results: [{ opId, status: "applied", saleId: 4210 }] } },
  };
}

beforeEach(() => {
  outboxMap.clear();
  postMock.mockReset();
});

describe("offline checkout readiness",()=>{
  const ready=()=>({business:2,location:3,user:1,checkedScope:"outbox:1:2:l3:t4",
    verifiedAt:Date.now(),receivedAt:Date.now(),canSell:true,accessUntil:new Date(Date.now()+60_000).toISOString(),
    checkedDestination:destination(),store:true,ready:true,sweep:null,bridge:null,
    expires:new Date(Date.now()+60_000).toISOString(),pending:0,disputed:0,shiftError:false});
  it("refuses expired access, a changed cashier, counter or server",async()=>{
    for(const change of [{canSell:false},{accessUntil:null},{receivedAt:Date.now()+120000},
      {verifiedAt:Date.now()+120000},{stationExpires:new Date(0).toISOString()},{expires:null},{user:2},{checkedScope:"outbox:1:2:l3:t5"},{checkedDestination:"https://other.example"}]){
      await expect(checkOfflineReady({...ready(),...change})).rejects.toThrow(/Reconnect/);
    }
  });
  it("requires a fresh catalog and a successful write and read",async()=>{
    const catalog={cachedAt:new Date().toISOString(),destination:destination()};
    vi.mocked(db.idbGet).mockResolvedValueOnce({...catalog,cachedAt:"2000-01-01"});
    await expect(checkOfflineReady(ready())).rejects.toThrow(/catalog/);
    vi.mocked(db.idbGet).mockResolvedValueOnce(catalog).mockResolvedValueOnce(undefined);
    await expect(checkOfflineReady(ready())).rejects.toThrow(/storage/);
    vi.mocked(db.idbGet).mockResolvedValueOnce(catalog).mockImplementationOnce(async()=>vi.mocked(db.idbPut).mock.calls.at(-1)?.[1]);
    await expect(checkOfflineReady(ready())).resolves.toBeUndefined();
  });
  it("blocks low disk space before recording a sale",async()=>{
    vi.stubGlobal("navigator",{storage:{estimate:async()=>({quota:10,usage:10})}});
    try{await expect(checkOfflineReady(ready())).rejects.toThrow(/low/);}
    finally{vi.unstubAllGlobals();}
  });
});

describe("offlineStore.syncNow — sale op contract", () => {
  it("holds a sale when the configured destination changed",async()=>{
    const entry=seedEntry({destination:"https://previous.example.test/api"});
    await useOfflineStore.getState().syncNow();
    expect(postMock).not.toHaveBeenCalled();
    expect(outboxMap.get(entry.clientSaleId)?.errorCode).toBe("CHECK_DESTINATION");
  });
  it("wraps the stored bare sale payload as { sale } when replaying", async () => {
    const entry = seedEntry();
    postMock.mockResolvedValueOnce(appliedResult(entry.clientSaleId));

    const { synced } = await useOfflineStore.getState().syncNow();

    expect(synced).toBe(1);
    expect(postMock).toHaveBeenCalledTimes(1);
    const [, body] = postMock.mock.calls[0]!;
    expect(body.ops).toHaveLength(1);
    expect(body.ops[0]).toMatchObject({
      opId: entry.clientSaleId,
      type: "sale.create",
      // The wrapped contract — not the bare payload.
      payload: { sale: bareSalePayload },
    });
    expect(outboxMap.get(entry.clientSaleId)?.status).toBe("synced");
  });

  it("keeps the original receipt and key for review after access is revoked", async () => {
    const entry = seedEntry();
    postMock.mockRejectedValueOnce({isAxiosError:true,response:{status:403,
      data:{code:"TERMINAL_REVOKED",message:"Verify this counter."}}});
    await useOfflineStore.getState().syncNow();
    expect(outboxMap.get(entry.clientSaleId)).toMatchObject({
      status:"failed",errorCode:"TERMINAL_REVOKED",payload:bareSalePayload,summary:{total:90},
    });
    expect(postMock).toHaveBeenCalledTimes(1);
  });

  it("marks the entry failed when the backend rejects the op", async () => {
    const entry = seedEntry();
    postMock.mockResolvedValueOnce({
      data: {
        data: {
          results: [
            { opId: entry.clientSaleId, status: "failed", error: "Stale price." },
          ],
        },
      },
    });

    const { failed } = await useOfflineStore.getState().syncNow();

    expect(failed).toBe(1);
    const stored = outboxMap.get(entry.clientSaleId);
    expect(stored?.status).toBe("failed");
    expect(stored?.lastError).toBe("Stale price.");
  });

  it("syncs a delivery fee as recorded and keeps the review message in the log", async () => {
    const delivery = { zoneId: 5, quotedFee: 40, name: "Buyer", phone: "01700000001", address: "12/A Road, Dhaka" };
    const entry = seedEntry({ payload: { ...bareSalePayload, delivery } });
    const message = "Offline sale recorded a delivery fee of ৳40.00. The current delivery fee is ৳55.00.";
    postMock.mockResolvedValueOnce({
      data: { data: { results: [{ opId: entry.clientSaleId, status: "applied", conflictId: 9, conflictMessage: message }] } },
    });
    expect(await useOfflineStore.getState().syncNow()).toEqual({ synced: 1, failed: 0 });
    expect(postMock.mock.calls[0]![1].ops[0].payload.sale.delivery).toEqual(delivery);
    expect(outboxMap.get(entry.clientSaleId)).toMatchObject({ status: "synced", conflictId: 9 });
    expect(useOfflineStore.getState().log).toContainEqual(expect.objectContaining({ kind: "conflict", detail: message }));
  });

  it("treats a duplicate replay as synced (idempotent replay)", async () => {
    const entry = seedEntry();
    postMock.mockResolvedValueOnce({
      data: {
        data: { results: [{ opId: entry.clientSaleId, status: "duplicate" }] },
      },
    });

    const { synced } = await useOfflineStore.getState().syncNow();

    expect(synced).toBe(1);
    expect(outboxMap.get(entry.clientSaleId)?.status).toBe("synced");
  });
});

it("retains a pending sale until its own acknowledgement arrives", async () => {
  const entry = seedEntry();
  postMock.mockResolvedValueOnce(appliedResult("another-op"))
    .mockResolvedValueOnce(appliedResult(entry.clientSaleId));
  expect((await useOfflineStore.getState().syncNow()).synced).toBe(0);
  expect(entry.status).toBe("pending");
  expect((await useOfflineStore.getState().syncNow()).synced).toBe(1);
  expect(postMock.mock.calls[0]![1]).toEqual(postMock.mock.calls[1]![1]);
});

it("preserves replay order after an unavailable server", async () => {
  const first = seedEntry();
  const next = seedEntry({ clientSaleId: "second" });
  postMock.mockRejectedValueOnce({ isAxiosError: true, response: { status: 503 } });
  await useOfflineStore.getState().syncNow();
  expect([first.status, next.status]).toEqual(["pending", "pending"]);
  expect(postMock).toHaveBeenCalledTimes(1);
});

it("stops replay if the register changes during submission", async () => {
  const entry = seedEntry();
  seedEntry({ clientSaleId: "second" });
  postMock.mockImplementationOnce(async () => {
    vi.mocked(db.registerScope).mockReturnValueOnce("outbox:1:2:l3:t5");
    return appliedResult(entry.clientSaleId);
  });
  await useOfflineStore.getState().syncNow();
  expect(entry.status).toBe("pending");
  expect(postMock).toHaveBeenCalledTimes(1);
});

it("waits for invoice evidence before closing a versioned cash sale", async () => {
  const entry = seedEntry({ version: 1 });
  postMock.mockResolvedValueOnce(appliedResult(entry.clientSaleId))
    .mockResolvedValueOnce({data: {data: {results: [{opId: entry.clientSaleId, status: "duplicate",
      saleId: 4210, invoiceNumber: "INV-4210", conflictId: 7}]}}});
  expect((await useOfflineStore.getState().syncNow()).synced).toBe(0);
  expect(entry.status).toBe("pending");
  expect((await useOfflineStore.getState().syncNow()).synced).toBe(1);
  expect(entry).toMatchObject({status: "synced", invoiceNumber: "INV-4210", conflictId: 7});
});

it("does not reinterpret a newer queue or send a later operation out of order", async () => {
  const next = seedEntry({ version: 2 });
  seedEntry({ clientSaleId: "later", version: 1 });
  await useOfflineStore.getState().syncNow();
  expect(postMock).not.toHaveBeenCalled();
  expect(next).toMatchObject({version: 2, status: "pending", attempts: 0});
});
