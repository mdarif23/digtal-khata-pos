#!/usr/bin/env node
import * as readline from "node:readline/promises";
import {listSpoolerPrinters} from "./adapters/spoolerAdapter.js";
import {createHash} from "node:crypto";
import {isIPv4} from "node:net";
import { existsSync } from "node:fs";
import * as os from "node:os";
import {
  clearCredentials,
  dataDir,
  defaultDeviceName,
  loadConfig,
  loadCredentials,
  configPath,
  isBackendOrigin,
  saveConfig,
  saveCredentials,
  validatePairingCode,
} from "./config/config.js";
import { pairTerminal, previewPairing, terminalSelf } from "./services/bridgeClient.js";
import { runLoop } from "./services/commandLoop.js";
import { formatReport, runDoctor, testKick } from "./diagnostics/doctor.js";
import type { BridgeConfig } from "./types.js";

/**
 * ezPos hardware bridge CLI.
 *
 *   pair     — exchange a one-time pairing code for a terminal secret
 *   run      — claim and execute drawer commands until stopped
 *   doctor   — diagnostics (config, credentials, backend, adapters)
 *   test-kick— disabled, use a supervised POS request (hardware must be attached)
 *
 * The bridge is outbound-only: it talks to the ezPos backend and never
 * listens on a port. All state lives in the data dir (see config.ts).
 */

function usage(): string {
  return [
    "Usage: ezpos-bridge <command>",
    "",
    "Commands:",
    "  pair [code] [--backend <url>] [--name <name>]",
    "  run [--config <path>]           claim + execute drawer commands",
    "  doctor                          diagnostics report",
    "  printer                         choose an exact Windows or network queue",
    "  test-kick                       disabled, use a supervised POS request",
    "",
    `Data dir: ${dataDir()} (override with EZPOS_BRIDGE_DATA_DIR)`,
  ].join("\n");
}

function argValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  return args[index + 1];
}

async function prompt(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

async function commandPair(args: string[]): Promise<void> {
  // Forgiving URL handling for hand-typed input: default the scheme, drop a
  // trailing /api (the POS copies its API base URL, which ends in /api — the
  // bridge appends /api/... itself), and strip a trailing slash.
  const rawUrl =
    argValue(args, "--backend") ??
    (await prompt("Backend URL (e.g. http://localhost:3000): "));
  let backendUrl = rawUrl.trim();
  if (!/^https?:\/\//i.test(backendUrl)) backendUrl = `https://${backendUrl}`;
  backendUrl = backendUrl
    .replace(/\/api\/?$/i, "")
    .replace(/\/$/, "");
  // First positional argument is the code (flags and their values skipped).
  const positional = args.find(
    (arg, index) =>
      arg !== "--backend" &&
      arg !== "--name" &&
      args[index - 1] !== "--backend" &&
      args[index - 1] !== "--name",
  );
  const code = validatePairingCode(
    positional ?? (await prompt("Pairing code (from ezPos → Hardware → Pair a terminal): ")),
  );
  const deviceName = argValue(args, "--name") ?? defaultDeviceName();

  const deviceInfo = {
    os: `${os.type()} ${os.release()} (${os.arch()})`,
    node: process.version,
    bridge: "0.1.0",
    hostname: os.hostname(),
  };

  if (!isBackendOrigin(backendUrl)) throw new Error("Use an HTTPS backend origin.");
  const config: BridgeConfig = existsSync(configPath()) ? loadConfig() :
    { backendUrl, pollIntervalMs: 2000, printers: [] };
  if (loadCredentials() && new URL(config.backendUrl).origin !== new URL(backendUrl).origin) {
    throw new Error("Unpair this bridge before changing its backend.");
  }
  const target = await previewPairing(backendUrl, code);
  if (!Number.isSafeInteger(target.businessId) || !Number.isSafeInteger(target.locationId)) {
    throw new Error("Invalid pairing destination.");
  }
  const branch = target.businessId + "/" + target.locationId;
  console.log("Destination", backendUrl, target.business, target.location, "Branch", branch,
    target.terminalId ? "Terminal #" + target.terminalId : "New terminal");
  const confirm = process.env.EZPOS_CONFIRM_BRANCH ?? await prompt("Type the business/branch IDs shown above to confirm: ");
  if (confirm !== branch) throw new Error("Branch confirmation cancelled.");
  const result = await pairTerminal(backendUrl, code, deviceName, deviceInfo);
  const credentials = { ...result, pairedAt: new Date().toISOString() };
  const self = await terminalSelf(backendUrl, credentials);
  if (!result.secret || !Number.isSafeInteger(result.terminalId) || !Number.isSafeInteger(result.locationId) ||
      result.locationId !== target.locationId || (target.terminalId !== null && result.terminalId !== target.terminalId) ||
      self.terminalId !== result.terminalId || self.locationId !== result.locationId || self.name !== result.terminalName) {
    throw new Error("Pairing verification failed. Check the terminal and location.");
  }
  config.backendUrl = backendUrl;
  saveConfig(config);
  saveCredentials(credentials);

  console.log(`Paired as terminal #${result.terminalId} "${result.terminalName}".`);
  console.log("Verified credentials saved.");
  console.log(`Backend URL saved: ${config.backendUrl}`);
  console.log("Next: choose an output with printer.cmd, verify with doctor.cmd, then use run.cmd.");
}

function commandRun(): void {
  const config = loadConfig();
  const credentials = loadCredentials();
  if (!credentials) {
    console.error("Not paired yet — run `pair` first.");
    process.exit(2);
  }
  console.log(
    `Bridge running: terminal #${credentials.terminalId} "${credentials.terminalName}" → ${config.backendUrl}`,
  );
  console.log(`Polling every ${config.pollIntervalMs} ms. Ctrl+C to stop.`);

  let stopping = false;
  const hooks = {
    log: (message: string) => console.log(`[${new Date().toISOString()}] ${message}`),
    onError: (message: string) => console.error(`[${new Date().toISOString()}] ${message}`),
  };
  const loop = runLoop(config, credentials, {
    hooks,
    shouldStop: () => stopping,
  }).catch((error: unknown) => {
    // AuthError = terminal rotated/deleted/revoked. Exit non-zero so a
    // service wrapper surfaces it; do not spin on rejected credentials.
    hooks.onError(`Bridge stopped: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  });

  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    console.log("\nStopping after the current cycle…");
    void Promise.race([
      loop,
      new Promise((resolve) => setTimeout(resolve, 5_000)),
    ]).then(() => process.exit(process.exitCode ?? 0));
  };
  if(process.env.EZPOS_SERVICE_HOST==="1"){
    const stop=()=>{process.stdin.pause();shutdown();};
    process.stdin.once("end",stop);
    process.stdin.once("data",stop);
  }
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function commandDoctor(args: string[]): Promise<void> {
  const report = await runDoctor();
  console.log(formatReport(report));
  if (args.includes("--test-tcp")) {
    try {
      const result = await testKick();
      console.log(`test kick: ${result}`);
    } catch (error) {
      console.error(`test kick failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  }
}

async function selectPrinter(){
  const config=loadConfig();
  const mode=await prompt("1 Windows drawer / 2 network drawer / 3 receipt and label queues: ");
  if(mode==="3"){
    const names=listSpoolerPrinters();
    names.forEach((name,i)=>console.log(i+1,name));
    const pick=async(label:string)=>{
      const n=Number(await prompt(label+" queue number (0 to disable): "));
      if(n===0)return undefined;
      const name=names[n-1];
      if(!name || names.filter(v=>v===name).length!==1)throw Error("Select an exact queue.");
      return name;
    };
    const receiptQueue=await pick("80mm ESC/POS");
    const labelQueue=await pick("50 × 38 mm TSPL");
    if(labelQueue && (labelQueue===receiptQueue || config.printers.some(p=>p.printerName===labelQueue))){
      throw Error("Keep the label queue separate from receipt and drawer queues.");
    }
    console.log("Receipt:",receiptQueue??"disabled","Labels:",labelQueue??"disabled");
    if(await prompt("Type SELECT to save without printing: ")==="SELECT"){
      if (receiptQueue !== config.receiptQueue) delete config.receiptPaperSensor;
      saveConfig({...config,receiptQueue,labelQueue});
      console.log("Saved. Restart the bridge.");
    }
    return;
  }
  let choice:BridgeConfig["printers"][number];
  if(mode==="1"){
    const names=listSpoolerPrinters();
    if(!names.length)throw Error("No queues visible to this Windows account.");
    names.forEach((name,i)=>console.log(i+1,name));
    const printerName=names[Number(await prompt("Queue number: "))-1];
    if(!printerName || names.filter(n=>n===printerName).length!==1)throw Error("Select a unique queue.");
    if(printerName===config.labelQueue)throw Error("A label printer cannot operate the drawer.");
    choice={kind:"spooler",name:"",printerName};
  }else if(mode==="2"){
    const host=await prompt("Printer IPv4 address: ");
    const port=Number(await prompt("Printer port (default 9100): ")||9100);
    if(!isIPv4(host)||!Number.isInteger(port)||port<1||port>65535)throw Error("Check host and port.");
    choice={kind:"rawTcp",name:"",host,port};
  }else throw Error("No changes made.");
  const route=choice.printerName??(choice.host+":"+choice.port);
  const previous=config.printers.find(p=>p.kind===choice.kind && (p.printerName??(p.host+":"+(p.port??9100)))===route);
  choice.name=previous?.name??("drawer-"+createHash("sha256").update(choice.kind+":"+route).digest("hex").slice(0,20));
  console.log("Drawer output:",route,"·",choice.name);
  if(await prompt("Type SELECT to save this output without operating it: ")!=="SELECT")return;
  if(!previous)config.printers.push(choice);
  if(config.printers.length>10||config.printers.filter(p=>p.name===choice.name).length!==1)throw Error("Ambiguous or full device list.");
  config.drawerPrinter=choice.name;
  saveConfig(config);
  console.log("Saved. Restart the bridge and verify the destination with your manager.");
}
async function main(): Promise<void> {
  const [command = "", ...args] = process.argv.slice(2);
  if (args.includes("--help") || command === "help") {
    console.log(usage());
    return;
  }
  switch (command) {
    case "pair":
      await commandPair(args);
      return;
    case "run":
      commandRun();
      return;
    case "printer": await selectPrinter(); return;
    case "doctor":
      await commandDoctor(args);
      return;
    case "test-kick":
      console.log(await testKick());
      return;
    case "unpair":
      clearCredentials();
      console.log("Credentials removed. The terminal remains registered in ezPos — deactivate or delete it there.");
      return;
    default:
      console.log(usage());
      process.exitCode = command === "" ? 0 : 1;
  }
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
