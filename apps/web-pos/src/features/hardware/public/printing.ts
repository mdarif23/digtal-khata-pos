import api from "@/api/axios";
import { currentTerminalId } from "@/auth/terminalBinding";
import type { HardwareCommand } from "../terminals.api";

export type PrintRoute = "browser" | "receipt" | "label" | "both";

function routeKey() {
  const terminal = currentTerminalId();
  if (!terminal) return null;
  const binding = localStorage.getItem("ezpos-terminal");
  const scope = binding?.endsWith("t" + terminal) ? binding : "station-" + terminal;
  return "ezpos.print." + scope;
}

export function getPrintRoute(): PrintRoute {
  const key = routeKey();
  const value = key && localStorage.getItem(key);
  return value === "both" || value === "label" || value === "receipt" ? value : "browser";
}

export function setPrintRoute(route: PrintRoute) {
  const key = routeKey();
  if (!key) throw new Error("Bind this computer before choosing printers.");
  localStorage.setItem(key, route);
}

export function usesLabelPrinter() {
  return ["both", "label"].includes(getPrintRoute());
}

export function usesReceiptPrinter() {
  return ["both", "receipt"].includes(getPrintRoute());
}

type Job = { type: "print_label"; bitmap: string; copies: number }
  | { type: "print_receipt"; bitmap: string; saleId: number; automatic: boolean };

export async function sendPrintJob(job: Job, expectedTerminal = currentTerminalId()) {
  if (!expectedTerminal || expectedTerminal !== currentTerminalId()) {
    throw new Error("The bound terminal changed. Check printer assignments.");
  }
  const requestId = crypto.randomUUID();
  const response = await api.post<{ data: HardwareCommand }>("/hardware/print", {
    ...job, requestId, terminalId: expectedTerminal,
  });
  const { id } = response.data.data;
  const deadline = Date.now() + 22000;
  let command = response.data.data;
  while (true) {
    if (command.id !== id || command.terminalId !== expectedTerminal || command.type !== job.type) {
      throw new Error("Unexpected printer response. Check the terminal history.");
    }
    if (command.status === "completed") return;
    if (command.status === "expired" || command.status === "failed") {
      throw new Error("Print job " + command.status + ". Check the assigned queue in the Windows bridge.");
    }
    if (Date.now() >= deadline || command.status === "unknown_outcome") {
      throw new Error("Print outcome uncertain. Check the printer before making a copy.");
    }
    await new Promise(resolve => setTimeout(resolve, 550));
    const status = await api.get<{ data: HardwareCommand }>("/hardware/print/" + id);
    command = status.data.data;
  }
}
