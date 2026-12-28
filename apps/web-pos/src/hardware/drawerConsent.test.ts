import { afterEach, expect, it, vi } from "vitest";
import { bindTerminalScope, persistTerminalBinding } from "../auth/terminalBinding";
import { useHardwareStore } from "./deviceManager";
import { requestDrawerOpen } from "../features/hardware/drawerCommands";

const { list, create } = vi.hoisted(() => ({ list: vi.fn(), create: vi.fn() }));
vi.mock("../features/hardware/terminals.api", () => ({
  getTerminalsApi: list, createDrawerCommandApi: create,
  getCommandStatusApi: vi.fn(), findDrawerRequest: vi.fn(),
}));
vi.mock("../api/axios", () => ({ onStoreServer: () => false }));
const counter = { id: 2, paired: true, status: "active" };
const enable = () => useHardwareStore.getState().setAutoDrawerKick(true);

afterEach(() => {
  useHardwareStore.getState().setAutoDrawerKick(false);
  localStorage.clear();
  vi.resetAllMocks();
});

it("ignores the legacy default-on flag, preserving the print mode only", async () => {
  bindTerminalScope(4, 1, 1);
  persistTerminalBinding(4, 1, 2);
  localStorage.setItem("ezpos-hardware", JSON.stringify({
    version: 0, state: {mode:"usb", autoDrawerKick:true, connected:true},
  }));
  await useHardwareStore.persist.rehydrate();
  expect(useHardwareStore.getState().mode).toBe("usb");
  expect(useHardwareStore.getState().connected).toBe(false);
  await requestDrawerOpen({saleId:42});
  expect(list).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
});

it("requires a fresh opt-in when a tab reloads or a counter is rebound", async () => {
  bindTerminalScope(4, 1, 1);
  persistTerminalBinding(4, 1, 2);
  list.mockResolvedValue([counter]);
  create.mockResolvedValue({id:10, saleId:42, terminalId:2, type:"drawer_open", status:"completed"});
  await requestDrawerOpen({saleId:41});
  expect(list).not.toHaveBeenCalled();
  enable();
  expect(JSON.parse(localStorage.getItem("ezpos-hardware")!).state).toEqual({mode:useHardwareStore.getState().mode});
  await requestDrawerOpen({saleId:42});
  expect(create).toHaveBeenCalledExactlyOnceWith(2,42,undefined,expect.any(String));
  await useHardwareStore.persist.rehydrate();
  await requestDrawerOpen({saleId:43});
  enable();
  bindTerminalScope(4, 1, 1);
  await requestDrawerOpen({saleId:44});
  expect(create).toHaveBeenCalledTimes(2);
  bindTerminalScope(4, 1, 2);
  await requestDrawerOpen({saleId:46});
  enable();
  persistTerminalBinding(5, 1, 2);
  await requestDrawerOpen({saleId:45});
  expect(list).toHaveBeenCalledTimes(2);
  expect(create).toHaveBeenCalledTimes(2);
});

it("cancels an in-flight pairing lookup even if the drawer is re-enabled", async () => {
  bindTerminalScope(4, 1, 1);
  persistTerminalBinding(4, 1, 2);
  enable();
  list.mockResolvedValue([counter]);
  const opening = requestDrawerOpen({saleId:42});
  useHardwareStore.getState().setAutoDrawerKick(false);
  enable();
  await opening;
  expect(list).toHaveBeenCalledTimes(1);
  expect(create).not.toHaveBeenCalled();
});
