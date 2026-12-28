import {
  createDrawerCommandApi,findDrawerRequest,
  getCommandStatusApi,
  getTerminalsApi,
  type HardwareCommand,
  type TerminalSummary,
} from "./terminals.api";
import { onStoreServer } from "../../api/axios";
import { currentTerminalId } from "../../auth/terminalBinding";
import { activeDrawerConsent, useHardwareStore } from "../../hardware/deviceManager";
import { getStoredLanguage } from "../../i18n/language";
import { queueFaultMessage } from "./public/queueFault";

/**
 * Drawer-open orchestration for the web POS.
 *
 * Managed commands never fall back to another device. Only an explicit
 * manual request with a successful empty pairing lookup may use WebUSB.
 *
 * The chosen terminal is remembered per browser ("this counter's drawer").
 * For a sale, only the terminal bound to this register can be used.
 * A manual action on an unbound PC can select a paired terminal.
 *
 * Note for the bridge phase: an HTTPS POS page fetching the LOCAL bridge
 * directly would hit Chrome's Local Network Access permission prompt —
 * this client deliberately talks only to the BACKEND, which relays to the
 * bridge over an outbound persistent channel (no LNA friction).
 */

const TERMINAL_PREF_KEY = "ezpos.drawerTerminalId";

const SETTLED = new Set(["completed", "failed", "expired", "unknown_outcome"]);

export function getPreferredTerminalId(): number | null {
  const raw = localStorage.getItem(TERMINAL_PREF_KEY);
  if (raw === null) return null;
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
}

export function setPreferredTerminalId(terminalId: number | null): void {
  if (terminalId === null) {
    localStorage.removeItem(TERMINAL_PREF_KEY);
  } else {
    localStorage.setItem(TERMINAL_PREF_KEY, String(terminalId));
  }
}

export interface DrawerOpenOutcome {
  opened: boolean;
  via: "terminal" | "usb" | "none";
  /** Status of the terminal command when one was authored. */
  commandId?:number;
  waiting?:{requestId:string;expiresAt:string;terminalId:number;reason:string};
  commandStatus?: HardwareCommand["status"] | undefined;
  error?: string | undefined;
}

/** The cashier may already be serving the next customer when a command settles. */
export function saleDrawerNotice(saleId: number, outcome: DrawerOpenOutcome) {
  if (outcome.opened || !outcome.error) return null;
  const title = getStoredLanguage() === "bn"
    ? `বিক্রয় #${saleId} · ক্যাশ ড্রয়ার দেখুন`
    : `Sale #${saleId} · Check the cash drawer`;
  return {
    title,
    description: outcome.error,
    ...(outcome.commandStatus === "completed"
      ? { type: "info" as const }
      : { type: "warning" as const, priority: "high" as const, timeout: 12000 }),
  };
}

/** Fetches the location's paired, active terminals. */
export async function listPairedTerminals(): Promise<TerminalSummary[]> {
  const terminals = await getTerminalsApi();
  return terminals.filter(t => t.paired && t.status === "active");
}

/**
 * Resolves the terminal to target: the remembered preference, else the
 * single paired terminal at this location, else none (ambiguous).
 */
export async function resolveDrawerTerminal(): Promise<TerminalSummary | null> {
  const paired = (await getTerminalsApi()).filter(t => t.paired);
  const terminals = paired.filter(t => t.status === "active");
  const preferredId = currentTerminalId() ?? getPreferredTerminalId();
  if (preferredId !== null) {
    const preferred = terminals.find(t => t.id === preferredId);
    if (!preferred) throw new Error("Selected drawer unavailable. Check Hardware settings.");
    return preferred;
  }
  if (paired.length === 0) return null;
  if (terminals.length === 1) return terminals[0]!;
  throw new Error("Select an active drawer in Hardware settings.");
}

function matchesDrawer(command: HardwareCommand, terminalId: number, saleId: number | null) {
  return Number.isSafeInteger(command.id) && command.id > 0 &&
    command.type === "drawer_open" && command.terminalId === terminalId && command.saleId === saleId;
}

function drawerFailureMessage(command: HardwareCommand) {
  const bn = getStoredLanguage() === "bn";
  const fault = queueFaultMessage(command.result?.queue);
  const message = fault
    ? (bn ? "ড্রয়ারে সংকেত পাঠানো হয়নি। " : "Drawer signal blocked. ") + fault
    : (bn ? "ড্রয়ারের অনুরোধ ব্যর্থ হয়েছে। ড্রয়ার ও কমান্ডের ইতিহাস দেখুন।"
      : "Drawer request failed. Check the drawer and command history.");
  if (command.saleId === null) return message;
  return message + (bn ? " বিক্রয় সংরক্ষিত হয়েছে। আবার পেমেন্ট নেবেন না।"
    : " Sale saved. Do not take payment again.");
}

async function pollCommand(
  command: HardwareCommand,
  timeoutMs = 16_000,
): Promise<HardwareCommand> {
  // Keep the wait bounded even if the register clock is corrected mid-poll.
  const deadline = performance.now() + timeoutMs;
  let last: HardwareCommand | undefined;
  while (performance.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 700));
    try {
      const update = await getCommandStatusApi(command.id);
      if (update.id !== command.id || !matchesDrawer(update, command.terminalId, command.saleId)) {
        return { ...command, status: "unknown_outcome" };
      }
      if (SETTLED.has(update.status)) return update;
      last = update;
    } catch {
      // Status polling is best-effort; the backend ledger holds the truth.
    }
  }
  return last ?? { ...command, status: "unknown_outcome" };
}

/** Authors a drawer-open command and waits for the bridge's outcome. */
export async function openDrawerViaTerminal(
  terminalId: number,
  saleId?: number,
  reason?: string,
  requestId:string=crypto.randomUUID(),
): Promise<DrawerOpenOutcome> {
  try {
    let command:HardwareCommand;
    try {
      const result=await createDrawerCommandApi(terminalId,saleId,reason,requestId);
      if("approvalRequired" in result){
        if(result.requestId!==requestId || !reason || saleId!=null)throw Error("Unexpected approval.");
        return {via:"terminal",opened:false,waiting:{terminalId,reason,requestId,expiresAt:result.expiresAt}};
      }
      command=result;
    }
    catch {
      try {command=await findDrawerRequest(requestId);}
      catch {throw new Error("No confirmation. Check drawer history before taking any further action.");}
    }
    if (!command || !matchesDrawer(command, terminalId, saleId ?? null)) {
      throw new Error("No matching confirmation. Check drawer history before taking any further action.");
    }
    const remaining=Date.parse(command.expiresAt)-Date.now();
    const settled = SETTLED.has(command.status) ? command : await pollCommand(command,
      Number.isFinite(remaining)?Math.min(61000,Math.max(700,remaining+900)):16000);
    return {
      opened: false,
      via: "terminal",
      commandId:command.id,commandStatus: settled.status,
      error:
        settled.status === "completed"
          ? "Signal sent. Check the drawer in person."
          : settled.status === "failed"
            ? drawerFailureMessage(settled)
            : settled.status === "expired"
              ? "No bridge claimed the drawer command in time."
              : "The drawer outcome is unknown — check the bridge.",
    };
  } catch (error) {
    return {
      opened: false,
      via: "terminal",
      error: error instanceof Error ? error.message : "Drawer command failed.",
    };
  }
}

/** The WebUSB path, unchanged — for counters without a bridge terminal. */
async function openDrawerViaUsb(): Promise<DrawerOpenOutcome> {
  const hardware = useHardwareStore.getState();
  const result = await hardware.kickDrawer();
  return {
    opened: false, commandStatus:result.ok?"completed":"unknown_outcome",
    via: "usb",
    error: result.ok ? "Signal sent. Check the drawer in person." : result.error,
  };
}

/**
 * Full orchestration used after cash sales and by the manual kick button.
 * Fire-and-forget safe: resolves a result, never throws.
 */
export async function requestDrawerOpen(options: {
  saleId?: number;
  /** Manual kicks without a sale need the without-sale permission server-side. */
  reason?: string;
} = {}): Promise<DrawerOpenOutcome> {
  try {
    if (options.saleId !== undefined) {
      // The API authorizes the bound counter, shift, cashier and accepted cash
      // sale atomically. Never select another drawer or retry with WebUSB.
      const counter = currentTerminalId();
      if (!counter) {
        return { opened: false, via: "none", error: "Bind this computer to a paired drawer before opening a shift." };
      }
      // Installed registers cannot enumerate other terminals. Main reserves
      // the saved sale once and the API checks the live bridge and shift.
      if (window.ezposDesktop) {
        if (window.ezposDesktop.autoDrawer !== true || window.ezposDesktop.terminalId !== counter) {
          return { opened: false, via: "none", error: "Check this register’s drawer assignment." };
        }
        return await openDrawerViaTerminal(counter, options.saleId);
      }
      const consent = activeDrawerConsent();
      if (!consent) return { opened: false, via: "none" };
      const assigned = (await listPairedTerminals()).find(terminal => terminal.id === counter);
      if (!assigned || currentTerminalId() !== counter || activeDrawerConsent() !== consent) {
        return { opened: false, via: "none", error: "The assigned drawer is unavailable. Check Hardware settings." };
      }
      return await openDrawerViaTerminal(counter, options.saleId);
    }
    const terminal = await resolveDrawerTerminal();
    if (terminal) return await openDrawerViaTerminal(terminal.id, undefined, options.reason);
    if (options.reason?.trim() && !onStoreServer() && !currentTerminalId()) {
      const hardware = useHardwareStore.getState();
      if (hardware.mode === "usb" && hardware.connected) return await openDrawerViaUsb();
    }
    return { opened: false, via: "none", error: "Automatic opening requires a paired drawer. Check Hardware settings." };
  } catch (error) {
    return {
      opened: false, via: "none",
      error: error instanceof Error ? error.message : "Could not verify the drawer. Check Hardware settings.",
    };
  }
}
