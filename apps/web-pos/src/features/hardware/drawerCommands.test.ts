import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { requestDrawerOpen, saleDrawerNotice, setPreferredTerminalId } from "./drawerCommands";

const { list, create, read, find, kick } = vi.hoisted(() => ({
  list: vi.fn(), create: vi.fn(), read: vi.fn(), find: vi.fn(), kick: vi.fn(),
}));
vi.mock("./terminals.api", () => ({
  findDrawerRequest: find, getTerminalsApi: list, createDrawerCommandApi: create, getCommandStatusApi: read,
}));
vi.mock("../../hardware/deviceManager", () => ({
  activeDrawerConsent: () => counter,
  useHardwareStore: { getState: () => ({ mode: "usb", connected: true, kickDrawer: kick }) },
}));

const storeRuntime = vi.hoisted(() => vi.fn(() => false));
const bound = vi.hoisted(() => vi.fn<() => number | null>(() => null));
vi.mock("../../auth/terminalBinding", () => ({ currentTerminalId: bound }));
vi.mock("../../api/axios",()=>({onStoreServer:storeRuntime}));
const counter = { id: 1, paired: true, status: "active" };
const command = { id: 8, terminalId: 1, type: "drawer_open", saleId: 42, status: "completed" };
beforeEach(() => {
  vi.resetAllMocks();
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
  });
  list.mockResolvedValue([counter]);
  find.mockRejectedValue(new Error("unknown"));
  kick.mockResolvedValue({ ok: true });
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it("uses only the opted-in Windows counter without listing terminals or falling back to USB", async () => {
  bound.mockReturnValue(1);
  for (const desktop of [{ terminalId: 1 }, { terminalId: 2, autoDrawer: true }]) {
    vi.stubGlobal("ezposDesktop", desktop);
    expect(await requestDrawerOpen({ saleId: 42 })).toMatchObject({ via: "none" });
  }
  expect(create).not.toHaveBeenCalled();
  vi.stubGlobal("ezposDesktop", { terminalId: 1, autoDrawer: true });
  create.mockResolvedValue(command);
  expect(await requestDrawerOpen({ saleId: 42 })).toMatchObject({ via: "terminal", commandStatus: "completed" });
  expect(create).toHaveBeenCalledExactlyOnceWith(1, 42, undefined, expect.any(String));
  expect(list).not.toHaveBeenCalled();
  expect(kick).not.toHaveBeenCalled();
});

it.each(["permission denied", "response lost"])("never pulses USB after %s", async message => {
  bound.mockReturnValue(1);
  create.mockRejectedValue(new Error(message));
  expect(await requestDrawerOpen({ saleId: 9 })).toMatchObject({ via: "terminal", opened: false });
  expect(create).toHaveBeenCalledTimes(1);
  expect(kick).not.toHaveBeenCalled();
});

it("requires a bound active paired counter even if there is only one available", async () => {
  setPreferredTerminalId(1);
  expect((await requestDrawerOpen({ saleId: 42 })).via).toBe("none");
  bound.mockReturnValue(2);
  expect((await requestDrawerOpen({ saleId: 42 })).via).toBe("none");
  bound.mockReturnValue(1);
  list.mockResolvedValueOnce([{ ...counter, paired: false }]);
  expect((await requestDrawerOpen({ saleId: 42 })).via).toBe("none");
  list.mockResolvedValueOnce([{ ...counter, status: "inactive" }]);
  expect((await requestDrawerOpen({ saleId: 42 })).via).toBe("none");
  bound.mockReturnValueOnce(1).mockReturnValue(2);
  expect((await requestDrawerOpen({ saleId: 42 })).via).toBe("none");
  expect(create).not.toHaveBeenCalled();
  expect(kick).not.toHaveBeenCalled();
});

it("sends a sale command to the bound drawer only and never infers a physical opening", async () => {
  setPreferredTerminalId(1);
  bound.mockReturnValue(2);
  list.mockResolvedValue([counter, { ...counter, id: 2 }]);
  create.mockResolvedValue({ ...command, terminalId: 2 });
  expect(await requestDrawerOpen({ saleId: 42 })).toMatchObject({
    via: "terminal", opened: false, commandStatus: "completed", commandId: 8,
  });
  expect(create).toHaveBeenCalledExactlyOnceWith(2, 42, undefined, expect.any(String));
  expect(kick).not.toHaveBeenCalled();
});

it("recovers a lost acknowledgement by request ID and tolerates a status outage without resending", async () => {
  vi.useFakeTimers();
  bound.mockReturnValue(1);
  create.mockRejectedValue(new Error("connection lost"));
  find.mockResolvedValue({ ...command, status: "received" });
  read.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(command);
  const result = requestDrawerOpen({ saleId: 42 });
  await vi.advanceTimersByTimeAsync(1500);
  expect(await result).toMatchObject({ via: "terminal", opened: false, commandId: 8, commandStatus: "completed" });
  expect(create).toHaveBeenCalledTimes(1);
  expect(find).toHaveBeenCalledExactlyOnceWith(create.mock.calls[0]?.[3]);
  expect(read.mock.calls).toEqual([[8], [8]]);
  expect(kick).not.toHaveBeenCalled();
});

it.each([{ saleId: 43 }, { terminalId: 2 }, { type: "receipt_print" }, { id: 0 }])(
  "does not claim success for a mismatched recovered command %o", async mismatch => {
    bound.mockReturnValue(1);
    create.mockRejectedValue(new Error("lost reply"));
    find.mockResolvedValue({ ...command, ...mismatch });
    const result = await requestDrawerOpen({ saleId: 42 });
    expect(result.commandStatus).not.toBe("completed");
    expect(result.error).toMatch(/check drawer history/i);
    expect(create).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
    expect(kick).not.toHaveBeenCalled();
  },
);

it("keeps the drawer outcome uncertain if polling returns a different command", async () => {
  vi.useFakeTimers();
  bound.mockReturnValue(1);
  create.mockResolvedValue({ ...command, status: "received" });
  read.mockResolvedValue({ ...command, id: 99 });
  const result = requestDrawerOpen({ saleId: 42 });
  await vi.advanceTimersByTimeAsync(17_000);
  expect(await result).toMatchObject({ commandId: 8, commandStatus: "unknown_outcome", opened: false });
  expect(create).toHaveBeenCalledTimes(1);
  expect(kick).not.toHaveBeenCalled();
});

it("ends a polling outage without retrying the drawer after the register clock moves back", async () => {
  vi.useFakeTimers();
  bound.mockReturnValue(1);
  create.mockResolvedValue({ ...command, status: "received" });
  read.mockRejectedValue(new Error("service offline"));
  const result = requestDrawerOpen({ saleId: 42 });
  await vi.advanceTimersByTimeAsync(800);
  vi.setSystemTime(Date.now() - 60_000);
  await vi.advanceTimersByTimeAsync(16_000);
  expect(await result).toMatchObject({ commandId: 8, commandStatus: "unknown_outcome", opened: false });
  expect(create).toHaveBeenCalledTimes(1);
  expect(kick).not.toHaveBeenCalled();
});

it.each([
  ["paper_out", /out of paper.*reload the roll.*close the cover/i],
  ["jammed", /clear the paper jam/i],
  ["offline", /power and connection/i],
  ["attention", /cover and warning light/i],
  ["missing", /assigned printer/i],
  ["unknown", /readiness could not be verified/i],
  ["unavailable", /readiness could not be verified/i],
] as const)("explains a blocked %s drawer after payment without retrying", async (queue, advice) => {
  vi.useFakeTimers();
  bound.mockReturnValue(1);
  create.mockResolvedValue({ ...command, status: "received" });
  read.mockResolvedValue({ ...command, status: "failed", result: { queue, reason: "private driver details" } });
  const pending = requestDrawerOpen({ saleId: 42 });
  await vi.advanceTimersByTimeAsync(700);
  const result = await pending;
  expect(result).toMatchObject({ opened: false, commandStatus: "failed", commandId: 8 });
  expect(result.error).toMatch(advice);
  expect(result.error).toContain("Sale saved. Do not take payment again.");
  expect(result.error).not.toContain("private driver details");
  expect(create).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledExactlyOnceWith(8);
  expect(kick).not.toHaveBeenCalled();
});

it("localizes a recovered paper fault and avoids payment claims for a manual request", async () => {
  localStorage.setItem("ezpos.lang", "bn");
  bound.mockReturnValue(1);
  const failed = { ...command, status: "failed", result: { queue: "paper_out" } };
  create.mockRejectedValueOnce(new Error("lost")).mockResolvedValueOnce({ ...failed, saleId: null });
  find.mockResolvedValue(failed);
  const sale = await requestDrawerOpen({ saleId: 42 });
  expect(saleDrawerNotice(42, sale)?.title).toBe("বিক্রয় #42 · ক্যাশ ড্রয়ার দেখুন");
  expect(sale.error).toContain("কাগজ শেষ");
  expect(sale.error).toContain("আবার পেমেন্ট নেবেন না");
  const manual = await requestDrawerOpen({ reason: "Count float" });
  expect(manual.error).toContain("কাগজ শেষ");
  expect(manual.error).not.toContain("পেমেন্ট");
  expect(create).toHaveBeenCalledTimes(2);
  expect(kick).not.toHaveBeenCalled();
});

it("labels a delayed drawer warning with the original sale after the next command settles", async () => {
  vi.useFakeTimers();
  bound.mockReturnValue(1);
  create.mockResolvedValueOnce({ ...command, status: "received" })
    .mockResolvedValueOnce({ ...command, id: 9, saleId: 43 });
  read.mockResolvedValue({ ...command, status: "failed", result: { queue: "paper_out" } });
  const notify = async (saleId: number) => saleDrawerNotice(saleId, await requestDrawerOpen({ saleId }));
  const delayed = notify(42);
  await vi.advanceTimersByTimeAsync(1);
  expect(await notify(43)).toMatchObject({ title: "Sale #43 · Check the cash drawer", type: "info" });
  await vi.advanceTimersByTimeAsync(700);
  expect(await delayed).toMatchObject({
    title: "Sale #42 · Check the cash drawer", type: "warning", priority: "high",
    description: expect.stringContaining("Do not take payment again."),
  });
  expect(create).toHaveBeenCalledTimes(2);
  expect(kick).not.toHaveBeenCalled();
});

it("ignores unrecognized driver data and treats uncertain dispatch separately", async () => {
  bound.mockReturnValue(1);
  create.mockResolvedValueOnce({ ...command, status: "failed", result: { queue: "private driver details" } })
    .mockResolvedValueOnce({ ...command, status: "unknown_outcome", result: { queue: "paper_out" } });
  const failed = await requestDrawerOpen({ saleId: 42 });
  expect(failed.error).toMatch(/check the drawer and command history/i);
  expect(failed.error).not.toContain("private driver details");
  const uncertain = await requestDrawerOpen({ saleId: 42 });
  expect(uncertain.error).toMatch(/outcome is unknown/i);
  expect(uncertain.error).not.toMatch(/blocked|paper/i);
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
  create.mockResolvedValue({ ...command, saleId: null, status: "pending" });
  read.mockResolvedValue({ ...command, saleId: null, status });
  const outcome = requestDrawerOpen({ reason: "manual" });
  await vi.advanceTimersByTimeAsync(800);
  expect(await outcome).toMatchObject({ via: "terminal", opened:false,commandStatus:status });
  expect(create).toHaveBeenCalledWith(1, undefined, "manual",expect.any(String));
  expect(kick).not.toHaveBeenCalled();
});
