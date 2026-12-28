import { drawerPrinter } from "../config/config.js";
import { printerStates } from "../diagnostics/printerHealth.js";
import type { BridgeCommand, BridgeConfig, DrawerAdapter } from "../types.js";
import { listSpoolerPrinters, requireReadyQueue, spoolDocument } from "./spoolerAdapter.js";

// Fixed raster geometry only. Queue names, control bytes and cut policy are
// local to the bridge and cannot be supplied in a POS request.
export function encodePrint(command: BridgeCommand): Buffer {
  const job = command.print;
  if (!job || !Number.isInteger(job.copies) || job.copies < 1 || job.copies > 50 ||
      typeof job.bitmap !== "string" || !job.bitmap.length || job.bitmap.length > 96000) throw Error("Invalid job");
  const data = Buffer.from(job.bitmap, "base64");
  if (data.toString("base64") !== job.bitmap) throw Error("Invalid image");
  if (command.type === "print_label" && data.length === 49 * 296) {
    // TSPL uses white=1 in overwrite mode. Never accept control text from the client.
    for (let i = 0; i < data.length; i++) data[i] = data[i]! ^ 255;
    return Buffer.concat([Buffer.from("SIZE 50 mm,38 mm\r\nCLS\r\nBITMAP 0,0,49,296,0,"),
      data, Buffer.from("\r\nPRINT 1," + job.copies + "\r\n")]);
  }
  if (command.type !== "print_receipt" || job.copies !== 1 || !command.saleId || data.length % 72) {
    throw Error("Invalid receipt");
  }
  const rows = data.length / 72;
  return Buffer.concat([Buffer.from([27,64,29,118,48,0,72,0,rows & 255,rows >> 8]),
    data, Buffer.from([10,10,10,10,29,86,0])]);
}

export function printAdapter(config: BridgeConfig, command: BridgeCommand,
  enumerate = listSpoolerPrinters, spool = spoolDocument, health = printerStates): DrawerAdapter | null {
  const queue = command.type === "print_receipt" ? config.receiptQueue : config.labelQueue;
  if (!queue || config.labelQueue && [config.receiptQueue, drawerPrinter(config)?.printerName]
    .some(name => name?.toLowerCase() === config.labelQueue!.toLowerCase())) return null;
  let bytes: Buffer;
  try {
    bytes = encodePrint(command);
  } catch {
    return null;
  }
  return {
    printer: { name: queue, kind: "spooler", printerName: queue },
    async kick(deadline = 0) {
      const sensor = command.type === "print_receipt" ? config.receiptPaperSensor : undefined;
      await requireReadyQueue(queue, deadline, enumerate, health, sensor, command.type === "print_label");
      const sent = spool(queue, "ezPos " + command.type + " #" + command.id, bytes, deadline);
      return { sent, detail: { adapter: "spooler", route: command.type, copies: command.print!.copies,
        note: sent ? "Accepted by the Windows queue. Check physical output."
          : "Queue submission uncertain. Check physical output before printing another copy." } };
    },
    dispose() {},
  };
}
