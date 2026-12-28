import { execFile } from "node:child_process";
import { join } from "node:path";
import { queueCheck, type QueueState, type ReceiptPaperSensor } from "@ezpos/windows-printer";
export { classifyPrinter, classifyQueue, rollState, type QueueState } from "@ezpos/windows-printer";

export async function printerStates(queue?: string, sensor?: ReceiptPaperSensor, labelDispatch = false): Promise<Map<string, QueueState>> {
  const check = queueCheck(queue, sensor, labelDispatch);
  if (!check || process.platform !== "win32" || !process.env.SystemRoot) return new Map();
  const program = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return new Promise(resolve => {
    execFile(program, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(check.script, "utf16le").toString("base64")],
      { windowsHide: true, timeout: check.timeoutMs, maxBuffer: 131072, encoding: "utf8", env: { ...process.env, ...check.env } },
      (error, stdout) => resolve(error ? new Map() : check.read(stdout)));
  });
}
export function printerAdvice(state:QueueState){
  switch(state){
    case "paper_out": return "Load paper, close the cover and verify the last receipt before printing a copy.";
    case "jammed": return "Clear the jam and inspect the last receipt.";
    case "offline": return "Check power, cable and the paused Windows queue.";
    case "attention": return "Check the printer display and Windows queue.";
    case "missing": return "Check the assigned queue under the service account.";
    case "unavailable": return "Check the Windows print spooler.";
    case "unknown": return "Printer verification failed. Check the Windows queue and USB connection.";
    default: return "Physical output still needs verification.";
  }
}
