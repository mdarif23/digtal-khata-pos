import type {
  AckStatus,
  BridgeCommand,
  BridgeConfig,
  DrawerAdapter,
  TerminalCredentials,
} from "../types.js";
import { DrawerKickError, isQueueFault } from "../types.js";
import {
  ackCommand,
  claimCommands,
  AuthError,
} from "./bridgeClient.js";
import {printerStates} from "../diagnostics/printerHealth.js";
import {hasUniqueQueue, listSpoolerPrinters} from "../adapters/spoolerAdapter.js";
import {executionLog} from "./execution.js";
import {drawerPrinter} from "../config/config.js";
import { createDrawerAdapter } from "../adapters/index.js";
import { printAdapter } from "../adapters/printAdapter.js";

/**
 * The command loop: claim → validate → execute → acknowledge.
 *
 * Safety rules (master prompt §10.3):
 * - Each claimed command is acknowledged through the one-way backend state
 *   machine; the bridge NEVER re-executes a command whose outcome is
 *   uncertain — an ambiguous kick is acked `unknown_outcome` and left to
 *   the human to verify.
 * - Adapter failures before any bytes leave the machine ack `failed`
 *   (retryable by the cashier, explicitly); failures after a write may
 *   have reached the printer ack `unknown_outcome`.
 * - Auth failures stop the loop (rotated/deleted terminal) — no retry
 *   hammering.
 */

export interface LoopHooks {
  log?: (message: string) => void;
  onError?: (message: string) => void;
}

/** Override all three together so a simulated poll never queries a live queue. */
export interface LoopIO {
  health: (config: BridgeConfig) => ReturnType<typeof routeHealth>;
  drawer: typeof createDrawerAdapter;
  document: typeof printAdapter;
}

let lastQueueCheck:{name:string;at:number;queue:string}|undefined;
export function routeHealth(config:BridgeConfig, enumerate=listSpoolerPrinters,
  health=enumerate===listSpoolerPrinters ? printerStates : undefined){
  const output=drawerPrinter(config);
  const version="0.1.0";
  if(!output)return {version,route:"unassigned",queue:"unknown"};
  if(output.kind==="rawTcp")return {version,route:"rawTcp",queue:"unknown"};
  const name=output.printerName??"";
  if(!lastQueueCheck||lastQueueCheck.name!==name||Date.now()<lastQueueCheck.at||Date.now()-lastQueueCheck.at>=30000){
    let queue="unavailable";
    try{queue=hasUniqueQueue(enumerate(),name)?"unknown":"missing";}catch{/* No probe transmission. */}
    const sample={name,at:Date.now(),queue};
    lastQueueCheck=sample;
    if(health && queue==="unknown"){
      // Poll asynchronously so an unresponsive driver cannot delay command acknowledgement.
      void Promise.resolve().then(()=>health(name)).then(states=>{
        sample.queue=states.get(name)??"unknown";
      }).catch(()=>{sample.queue="unavailable";});
    }
  }
  return {version,route:"spooler",queue:lastQueueCheck.queue};
}

/** Execute one claim/execute/ack cycle. The factory form supports drawer-only tests. */
export async function runOnce(
  config: BridgeConfig,
  credentials: TerminalCredentials,
  hooks: LoopHooks = {},
  io: LoopIO | typeof createDrawerAdapter = createDrawerAdapter,
): Promise<number> {
  const { health, drawer, document } = typeof io === "function"
    ? { health: routeHealth, drawer: io, document: printAdapter }
    : io;
  const journal=executionLog(config,credentials);
  for(const result of journal.pending()){
    try{
      const ack=await ackCommand(config.backendUrl,credentials,result.id,result.status,{recovered:true});
      if(ack.id===result.id && ack.status===result.status && ack.terminalId===credentials.terminalId) journal.confirmed(result.id);
    }catch(error){ if(error instanceof AuthError) throw error; }
  }
  const commands = await claimCommands(config.backendUrl, credentials, health(config));
  for (const command of commands) {
    await executeCommand(config, credentials, command, hooks, drawer, document);
  }
  return commands.length;
}

export async function executeCommand(
  config: BridgeConfig,
  credentials: TerminalCredentials,
  command: BridgeCommand,
  hooks: LoopHooks = {},
  adapterFactory: typeof createDrawerAdapter = createDrawerAdapter,
  documentFactory: typeof printAdapter = printAdapter,
): Promise<void> {
  const log = hooks.log ?? (() => undefined);
  const onError = hooks.onError ?? log;
  const ack = async (status: AckStatus, detail?: Record<string, unknown>) => {
    try {
      const confirmed = await ackCommand(
        config.backendUrl,
        credentials,
        command.id,
        status,
        detail,
      );
      if (confirmed?.id !== command.id || confirmed.status !== status || confirmed.terminalId !== credentials.terminalId) {
        throw new Error("Unexpected command acknowledgement.");
      }
      return true;
    } catch (error) {
      if (error instanceof AuthError) throw error;
      // A failed ack leaves the backend to sweep the command to
      // unknown_outcome — the safe default. Log and continue.
      onError(
        `Command #${command.id}: ack ${status} failed — ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  };

  if (command.terminalId !== credentials.terminalId || command.status !== "received") {
    onError("Ignoring an unclaimed command or a command for another terminal.");
    return;
  }
  const document = command.type === "print_label" || command.type === "print_receipt";
  if (!document && command.type !== "drawer_open") {
    await ack("failed", { reason: `unsupported command type ${command.type}` });
    return;
  }
  const deadline=Date.parse(command.expiresAt);
  if(!Number.isFinite(deadline) || deadline<=Date.now()){
    await ack("failed",{reason:"Missing or expired dispatch deadline."});
    return;
  }
  if (!await ack("validated")) return;

  const adapter = document ? documentFactory(config, command) : pickAdapter(config, adapterFactory);
  if (adapter === null) {
    await ack("failed", { reason: document ? "Check the assigned print queue and paper format" : "Select one drawer printer on this bridge" });
    return;
  }

  const journal=executionLog(config,credentials);
  const settle=async(status:"completed"|"unknown_outcome"|"failed",detail:Record<string,unknown>)=>{
    journal.record(command.id,status);
    const confirmed=await ack(status,detail);
    if(confirmed){
      try{journal.confirmed(command.id);}
      catch{onError("Saved receipt cleanup failed. Keep the execution log and verify disk access.");}
    }
    return confirmed;
  };
  let dispatchStarted=false;
  let outcomeRecorded=false;
  try {
    if (!await ack("executing")) return;
    if(!journal.begin(command.id)) return;
    if(deadline<=Date.now()){
      await settle("failed",{reason:"Expired before dispatch"});
      return;
    }
    dispatchStarted=true;
    const result = await adapter.kick(deadline);
    outcomeRecorded=true;
    if (!result.sent) {
      await settle("unknown_outcome", result.detail);
      return;
    }
    // Bytes were handed to the printer/spooler — report completed with the
    // honest caveat that no drawer-open sensor confirms the physics.
    if (!await settle("completed", result.detail)) return;
    log(`Command #${command.id}: ${document ? command.type : "drawer kick"} delivered via ${String(result.detail.adapter)}.`);
  } catch (error) {
    if (error instanceof AuthError) throw error;
    // A storage or reporting failure cannot change the physical outcome.
    // Leave the marker in place and let the server expire an uncertain action.
    if(outcomeRecorded||!dispatchStarted)throw error;
    if (error instanceof DrawerKickError && !error.bytesSent) {
      // Nothing left this machine — a plain, retryable failure.
      await settle("failed", {
        adapter: adapter.printer.kind, error: error.message,
        ...(isQueueFault(error.queue) && { queue: error.queue }),
      });
      onError(`Command #${command.id}: ${error.message}`);
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    await settle("unknown_outcome", { adapter: adapter.printer.kind, error: message });
    onError(`Command #${command.id}: ${message} — outcome reported as unknown.`);
  } finally {
    adapter.dispose();
  }
}

/** A stale or ambiguous assignment must never fall back to another queue. */
function pickAdapter(
  config: BridgeConfig,
  factory: typeof createDrawerAdapter,
): DrawerAdapter | null {
  const printer = drawerPrinter(config);
  if (!printer) return null;
  try {
    const sensor = printer.kind === "spooler" && printer.printerName === config.receiptQueue
      ? config.receiptPaperSensor : undefined;
    return factory(printer, sensor);
  } catch (error) {
    // Config/adapter construction errors are reported per-command; the
    // loop stays alive so a fix takes effect without a bridge restart.
    return {
      printer,
      kick: async () => {
        // Construction failed before anything could be sent — retryable.
        throw new DrawerKickError(
          error instanceof Error ? error.message : String(error),
          false,
        );
      },
      dispose: () => undefined,
    };
  }
}

export interface RunLoopOptions {
  hooks?: LoopHooks;
  io?: LoopIO;
  /** Maximum backoff between failed cycles (ms). */
  maxBackoffMs?: number;
  /** Injected clock/sleep for tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Stop predicate checked every cycle. */
  shouldStop?: () => boolean;
}

/**
 * Long-running loop with exponential backoff on network errors.
 * Auth failures throw immediately — the process should exit and the
 * operator should re-pair or check the terminal's status.
 */
export async function runLoop(
  config: BridgeConfig,
  credentials: TerminalCredentials,
  options: RunLoopOptions = {},
): Promise<void> {
  const log = options.hooks?.log ?? (() => undefined);
  const onError = options.hooks?.onError ?? log;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const maxBackoffMs = options.maxBackoffMs ?? 30_000;
  let backoff = config.pollIntervalMs;

  while (options.shouldStop?.() !== true) {
    try {
      const handled = await runOnce(config, credentials, options.hooks ?? {}, options.io);
      backoff = config.pollIntervalMs;
      if (handled > 0) {
        log(`Handled ${handled} command(s).`);
      }
    } catch (error) {
      if (error instanceof AuthError) {
        onError(
          "The backend rejected this terminal (rotated, deactivated, or deleted). " +
            "Re-pair the bridge or check the terminal in ezPos → Hardware.",
        );
        throw error;
      }
      onError(
        `Claim cycle failed — ${error instanceof Error ? error.message : String(error)}; retrying in ${Math.round(backoff / 1000)}s.`,
      );
      await sleep(backoff);
      backoff = Math.min(backoff * 2, maxBackoffMs);
      continue;
    }
    await sleep(config.pollIntervalMs);
  }
}
