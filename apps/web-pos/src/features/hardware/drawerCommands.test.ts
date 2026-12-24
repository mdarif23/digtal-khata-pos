import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { requestDrawerOpen, setPreferredTerminalId } from "./drawerCommands";

const { list, create, read, kick } = vi.hoisted(() => ({
  list: vi.fn(), create: vi.fn(), read: vi.fn(), kick: vi.fn(),
}));
vi.mock("./terminals.api", () => ({
  findDrawerRequest: vi.fn().mockRejectedValue(new Error("unknown")),getTerminalsApi: list, createDrawerCommandApi: create, getCommandStatusApi: read,
}));
vi.mock("../../hardware/deviceManager", () => ({
  useHardwareStore: { getState: () => ({ mode: "usb", connected: true, kickDrawer: kick }) },
}));

const storeRuntime = vi.hoisted(() => vi.fn(() => false));
vi.mock("../../api/axios",()=>({onStoreServer:storeRuntime}));
const counter = { id: 1, paired: true, status: "active" };
beforeEach(() => {
  vi.resetAllMocks();
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
  });
  list.mockResolvedValue([counter]);
  kick.mockResolvedValue({ ok: true });
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it.each(["permission denied", "response lost"])("never pulses USB after %s", async message => {
  create.mockRejectedValue(new Error(message));
  expect(await requestDrawerOpen({ saleId: 9 })).toMatchObject({ via: "terminal", opened: false });
  expect(create).toHaveBeenCalledTimes(1);
  expect(kick).not.toHaveBeenCalled();
});

it("requires a clear target and never switches a missing preference", async () => {
  list.mockRejectedValueOnce(new Error("unavailable"))
    .mockResolvedValueOnce([counter, { ...counter, id: 2 }])
    .mockResolvedValueOnce([{ ...counter, status: "inactive" }]);
  for (let i = 0; i < 3; i++) expect((await requestDrawerOpen({ reason: "manual" })).opened).toBe(false);
  setPreferredTerminalId(3);
  expect((await requestDrawerOpen({ reason: "manual" })).opened).toBe(false);
  expect(create).not.toHaveBeenCalled();
  expect(kick).not.toHaveBeenCalled();
});

it("prevents a managed store with no binding from using direct USB", async () => {
  list.mockResolvedValue([]);
  storeRuntime.mockReturnValueOnce(true);
  expect((await requestDrawerOpen({reason:"count cash"})).via).toBe("none");
  expect(kick).not.toHaveBeenCalled();
});

it("reserves unpaired USB for explicit manual use", async () => {
  list.mockResolvedValue([]);
  expect((await requestDrawerOpen({ saleId: 12 })).opened).toBe(false);
  expect(kick).not.toHaveBeenCalled();
  expect(await requestDrawerOpen({ reason: "manual" })).toMatchObject({opened:false,commandStatus:"completed"});
  expect(kick).toHaveBeenCalledTimes(1);
});

it("keeps a pending second approval separate from dispatch",async()=>{
  list.mockResolvedValue([counter]);
  create.mockImplementationOnce((_t,_s,_r,requestId)=>({approvalRequired:true,requestId,expiresAt:new Date().toISOString()}));
  const result=await requestDrawerOpen({reason:"Opening float"});
  expect(result.waiting?.requestId).toBe(create.mock.calls[0]?.[3]);
  expect(result.commandId).toBeUndefined();
  expect(read).not.toHaveBeenCalled();
  expect(kick).not.toHaveBeenCalled();
});

it.each(["completed", "unknown_outcome", "expired", "failed"])("respects managed status %s", async status => {
  vi.useFakeTimers();
  create.mockResolvedValue({ id: 8 });
  read.mockResolvedValue({ status });
  const outcome = requestDrawerOpen({ reason: "manual" });
  await vi.advanceTimersByTimeAsync(800);
  expect(await outcome).toMatchObject({ via: "terminal", opened:false,commandStatus:status });
  expect(create).toHaveBeenCalledWith(1, undefined, "manual",expect.any(String));
  expect(kick).not.toHaveBeenCalled();
});
