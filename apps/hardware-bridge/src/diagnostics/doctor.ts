import { drawerPrinter, loadConfig, loadCredentials, dataDir, redactSecret } from "../config/config.js";
import { terminalSelf } from "../services/bridgeClient.js";
import { createDrawerAdapter, RawTcpAdapter, SpoolerAdapter } from "../adapters/index.js";
import { printerStates,printerAdvice } from "./printerHealth.js";
import { listSpoolerPrinters } from "../adapters/spoolerAdapter.js";
import { buildDrawerKick } from "../protocols/escpos/commands.js";
import type { BridgeConfig, TerminalCredentials } from "../types.js";

export interface DoctorReport {
  dataDir: string;
  configOk: boolean;
  configError?: string;
  printers: string[];
  credentialsPresent: boolean;
  credentialsSummary?: string;
  backendOk: boolean;
  backendMessage: string;
  adapterOk: boolean;
  adapterMessage: string;
}

async function collect(
  config: BridgeConfig | null,
  credentials: TerminalCredentials | null,
): Promise<DoctorReport> {
  const printers: string[] = [];
  let adapterOk = false;
  let adapterMessage = "";

  if (config) {
    const states = config.receiptQueue || config.labelQueue || config.printers.some(p => p.kind === "spooler")
      ? await printerStates() : new Map<string, "listed">();
    for (const printer of config.printers) {
      const state=states.get(printer.printerName??"");
      printers.push(
        `${printer.name} (${printer.kind}${printer.kind === "rawTcp" ? ` ${printer.host}:${printer.port ?? 9100}` : ` → ${printer.printerName ?? "?"}`})`+(state?" "+state+" · "+printerAdvice(state):""),
      );
    }
    const first = drawerPrinter(config);
    if (!first) {
      adapterMessage = "No printer configured — drawer commands will be refused.";
    } else {
      try {
        const adapter = createDrawerAdapter(first);
        if (adapter instanceof RawTcpAdapter) {
          adapterMessage =
            `raw TCP adapter ready for ${first.host}:${first.port ?? 9100} ` +
            "(configured only, connectivity and drawer status unknown).";
          adapterOk = true;
        } else if (adapter instanceof SpoolerAdapter) {
          let spooler = "";
          try {
            const names = listSpoolerPrinters();
            adapterOk=names.includes(first.printerName!);
            spooler = names.length > 0 ? `spooler lists ${names.length} printer(s)` : "spooler lists no printers";
          } catch (error) {
            spooler = `spooler enumeration failed: ${error instanceof Error ? error.message : String(error)}`;
          }
          const state=states.get(first.printerName!);
          if(state&&state!=="listed")adapterOk=false;
          adapterMessage = `spooler adapter for "${first.printerName}" — ${spooler}. ${state??(adapterOk?"listed":"missing")}. ${printerAdvice(state??(adapterOk?"listed":"missing"))}`;

        }
        adapter.dispose();
      } catch (error) {
        adapterMessage = `Adapter error: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
    if (config.receiptQueue || config.labelQueue) {
      let queues: string[] = [];
      try { queues = listSpoolerPrinters(); } catch { /* Unavailable queues fail closed. */ }
      const problems: string[] = [];
      for (const [role, name] of [["Receipt", config.receiptQueue], ["Label", config.labelQueue]] as const) {
        if (!name) continue;
        const state = queues.filter(q => q === name).length === 1 ? states.get(name) ?? "unknown" : "missing";
        printers.push(`${role} → ${name} · ${state} · ${printerAdvice(state)}`);
        if (state !== "listed") problems.push(role);
      }
      if (!config.printers.length) {
        adapterOk = true;
        adapterMessage = "Print queues only. Drawer disabled.";
      }
      if (problems.length) {
        adapterOk = false;
        adapterMessage += " Check the configured queues for " + problems.join(", ") + ".";
      }
    }
  }

  let backendOk = false;
  let backendMessage = "No credentials — run `pair` first.";
  if (credentials && config) {
    try {
      const self = await terminalSelf(config.backendUrl, credentials);
      backendOk = true;
      backendMessage = `Authenticated as "${self.name}" (terminal #${self.terminalId}, location #${self.locationId}).`;
    } catch (error) {
      backendMessage = `Backend check failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  return {
    dataDir: dataDir(),
    configOk: config !== null,
    printers,
    credentialsPresent: credentials !== null,
    credentialsSummary: credentials
      ? `terminal #${credentials.terminalId} "${credentials.terminalName}", secret ${redactSecret(credentials.secret)}`
      : undefined,
    backendOk,
    backendMessage,
    adapterOk,
    adapterMessage,
  };
}

export async function runDoctor(): Promise<DoctorReport> {
  let config: BridgeConfig | null = null;
  let configError: string | undefined;
  try {
    config = loadConfig();
  } catch (error) {
    configError = error instanceof Error ? error.message : String(error);
  }
  const credentials = loadCredentials();
  return {...await collect(config, credentials),...(configError?{configError}:{})};
}

export function formatReport(report: DoctorReport): string {
  const lines: string[] = [];
  lines.push(`ezPos hardware bridge — diagnostics`);
  lines.push(`data dir:      ${report.dataDir}`);
  lines.push(`config:        ${report.configOk ? "OK" : `MISSING/INVALID — ${report.configError ?? ""}`}`);
  if (report.printers.length > 0) {
    for (const printer of report.printers) {
      lines.push(`  printer:     ${printer}`);
    }
  }
  lines.push(`credentials:   ${report.credentialsPresent ? report.credentialsSummary : "not paired"}`);
  lines.push(`backend:       ${report.backendOk ? "OK" : "FAIL"} — ${report.backendMessage}`);
  lines.push(`adapter:       ${report.adapterOk ? "OK" : "PROBLEM"} — ${report.adapterMessage}`);
  const kick = buildDrawerKick({ pin: 2 });
  lines.push(
    `esc/pos:       kick bytes ${Array.from(kick)
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join(" ")} (ESC p pin2 50ms/500ms)`,
  );
  return lines.join("\n");
}

/** Maintenance utilities cannot bypass the authorized POS request. */
export async function testKick(): Promise<string> {
  throw new Error("Use a supervised manual request in the POS with a reason.");

}
