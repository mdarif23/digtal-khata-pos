import { execFile } from "node:child_process";
import { join } from "node:path";
import { queueCheck, type ReceiptPaperSensor } from "@ezpos/windows-printer";

// Only reached immediately before native dispatch. A configured sensor
// must return an unambiguous reply for this queue. No fallback or retry.
export async function checkWindowsQueue(name: string, sensor?: ReceiptPaperSensor, labelDispatch = false) {
  const unavailable = labelDispatch ? "Label printer unavailable." : "Check printer and paper.";
  const check = queueCheck(name, sensor, labelDispatch);
  const root = process.env.SystemRoot;
  if (!check || process.platform !== "win32" || !root) throw Error(unavailable);
  const program = join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const state = await new Promise<string | undefined>(resolve => {
    execFile(program, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(check.script, "utf16le").toString("base64")],
      {windowsHide:true, timeout:check.timeoutMs, maxBuffer:32768, encoding:"utf8", env:{...process.env, ...check.env}},
      (error, stdout) => resolve(error ? undefined : check.read(stdout).get(name)));
  });
  if (state === "paper_out") throw Error("Printer is out of paper.");
  if (labelDispatch && state === "offline") throw Error("Label printer offline.");
  if (labelDispatch && state === "attention") throw Error("Label printer needs attention.");
  if (state !== "listed") throw Error(unavailable);
}
