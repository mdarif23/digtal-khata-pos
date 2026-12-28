import api from "@/api/axios";
import { isAxiosError } from "axios";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { currentTerminalId } from "@/auth/terminalBinding";
import { getStoredLanguage } from "@/i18n/language";
import { queueFaultMessage } from "./queueFault";
import type { HardwareCommand } from "../terminals.api";

// A matching failed command with a known queue fault stopped before dispatch.
export class LabelPreflightError extends Error {}

export type PrintRoute = "browser" | "receipt" | "label" | "both";
export const printSettingsEvent = "ezpos:print-settings";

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
  window.dispatchEvent(new Event(printSettingsEvent));
}

// The physical roll belongs to this counter, even when the cashier changes.
// This flag never enqueues a job. Resuming only allows future requests.
export function paperPaused(terminal: number) {
  return localStorage.getItem("ezpos.paperPaused." + terminal) === "1";
}

export function setPaperPaused(terminal: number, paused: boolean) {
  if (currentTerminalId() !== terminal) throw new Error("Terminal changed");
  const key = "ezpos.paperPaused." + terminal;
  if (paused) localStorage.setItem(key, "1");
  else localStorage.removeItem(key);
  window.dispatchEvent(new Event(printSettingsEvent));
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
  const bn = getStoredLanguage() === "bn";
  const receipt = job.type === "print_receipt";
  if (receipt && paperPaused(expectedTerminal)) {
    throw new Error(bn
      ? "রসিদ প্রিন্ট বন্ধ আছে। কাগজ ও কিউ দেখে প্রিন্ট চালু করুন।"
      : "Receipt printing is paused. Check the roll and Windows queue, then resume printing.");
  }
  // The bridge expires work after 20 s. Include both submission and status
  // requests in one budget, even if the API stops answering mid-print.
  const deadline = performance.now() + 22000;
  const uncertain = bn
    ? "প্রিন্ট হয়েছে কি না নিশ্চিত নয়। আবার প্রিন্ট করার আগে কাগজ ও উইন্ডোজ কিউ দেখুন।"
    : "Print outcome uncertain. Check the paper and Windows queue before making a copy.";
  async function request(
    submit: (signal: AbortSignal) => Promise<{ data: { data: HardwareCommand } }>,
  ) {
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0 || currentTerminalId() !== expectedTerminal) throw new Error(uncertain);
    // Axios can wait for a session refresh outside the network timeout.
    // Abort its signal as well so a late refresh cannot replay the job.
    const controller = new AbortController();
    const timeout = new Promise<never>((_, reject) => {
      controller.signal.addEventListener("abort", () => reject(new Error(uncertain)), { once: true });
    });
    const timer = setTimeout(() => controller.abort(), remaining);
    try {
      const response = await Promise.race([submit(controller.signal), timeout]);
      if (currentTerminalId() !== expectedTerminal) throw new Error(uncertain);
      return response.data?.data;
    } catch (error) {
      if (isAxiosError(error) && [400, 403, 404, 409].includes(error.response?.status ?? 0)) {
        throw new Error(getErrorMessage(error));
      }
      throw new Error(uncertain);
    } finally {
      clearTimeout(timer);
    }
  }
  const requestId = crypto.randomUUID();
  let command = await request(signal => api.post("/hardware/print", {
    ...job, requestId, terminalId: expectedTerminal,
  }, { signal }));
  const id = command?.id;
  const saleId = job.type === "print_receipt" ? job.saleId : null;
  while (true) {
    if (!Number.isSafeInteger(id) || id <= 0 || command?.id !== id ||
      command.terminalId !== expectedTerminal || command.type !== job.type || command.saleId !== saleId) {
      throw new Error("Unexpected printer response. Check the terminal history.");
    }
    if (command.status === "completed") return;
    if (command.status === "failed") {
      const fault = queueFaultMessage(command.result?.queue);
      if (fault) {
        if (!receipt) {
          const offline = command.result?.queue === "offline";
          const reason = offline
            ? (bn ? "লেবেল প্রিন্টার অফলাইন। পাওয়ার ও ইউএসবি সংযোগ দেখুন।"
                  : "Label printer offline. Check power and the USB cable.")
            : fault;
          throw new LabelPreflightError(reason + (bn
            ? " এই লেবেল পাঠানো হয়নি। উইন্ডোজ কিউ দেখে আবার চেষ্টা করুন।"
            : " This label was not sent. Check the Windows queue before retrying."));
        }
        if (receipt && command.result?.queue === "paper_out") {
          // Keep the original fault visible even if browser storage is full.
          try { setPaperPaused(expectedTerminal, true); } catch { /* show the paper warning below */ }
        }
        const check = bn
          ? "আবার প্রিন্ট করার আগে কিউ ও শেষ প্রিন্ট দেখুন।"
          : "Check the queue and last printout before making a copy.";
        throw new Error(fault + " " + check);
      }
    }
    if (command.status === "expired" || command.status === "failed") {
      throw new Error("Print job " + command.status + ". Check the assigned queue in the Windows bridge.");
    }
    if (!["pending", "received", "validated", "executing"].includes(command.status)) {
      throw new Error(uncertain);
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(550, deadline - performance.now())));
    command = await request(signal => api.get("/hardware/print/" + id, { signal }));
  }
}
