import { safeStorage } from "electron";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { DeviceVault } from "@ezpos/pos-core";
import { waitForWindowsProfile } from "../../profile";
import type { Journal } from "../../journal";

type Stored = Awaited<ReturnType<DeviceVault["read"]>>;
type Target = { origin: string; businessId: number; locationId: number; terminalId: number };
export const receiptPaperSensor = z.object({
  queue: z.string().min(1).max(512),
  port: z.string().max(32).regex(/^USB\d+$/),
  usbModel: z.string().regex(/^VID_[0-9a-f]{4}&PID_[0-9a-f]{4}(&MI_[0-9a-f]{2})?$/i),
}).strict();
export type ReceiptPaperSensor = z.infer<typeof receiptPaperSensor>;
type Secrets = {
  device: { installationId: string; installationKey: string; platform: "windows" };
  target?: Target; session: Stored; printer?: string; width?: 58 | 80; labelPrinter?: string;
  receiptPaperSensor?: ReceiptPaperSensor;
  autoDrawer?: boolean;
};

// Compare without changing the exact device names used for routing.
export function distinctPrinters(printer?: string, labelPrinter?: string): boolean {
  return typeof printer === "string" && !!printer.trim() &&
    typeof labelPrinter === "string" && !!labelPrinter.trim() &&
    printer.trim().toLowerCase() !== labelPrinter.trim().toLowerCase();
}

// Only the Electron main process can open this installation. No printer,
// device or session update may replace the in-memory state before disk commit.
export class WindowsProfile implements DeviceVault {
  readonly ready: Promise<boolean>;
  private readonly file: string;
  private data: Secrets;

  constructor(folder: string, db: Pick<Journal, "summary">, startup?: AbortSignal) {
    if (!safeStorage.isEncryptionAvailable()) throw Error("Windows protected storage is unavailable.");
    this.file = join(folder, "device.bin");
    if (existsSync(this.file)) {
      this.data = JSON.parse(safeStorage.decryptString(readFileSync(this.file)));
      this.ready = Promise.resolve(true);
    } else {
      if (db.summary().recorded) throw Error("Recover the original installation before pairing.");
      this.data = { device: { installationId: randomUUID(), installationKey: randomBytes(32).toString("base64url"), platform: "windows" }, session: null };
      this.ready = this.prepareVault(folder, startup).then(() => true, () => false);
    }
  }

  private async prepareVault(folder: string, startup?: AbortSignal) {
    if (process.platform === "win32") {
      // Initialize encryption without committing a device identity yet.
      safeStorage.encryptString("ezPos profile check");
      await waitForWindowsProfile(folder, 20000, startup);
    }
    startup?.throwIfAborted();
    this.persist(this.data);
  }
  private persist(next: Secrets) {
    writeFileSync(this.file + ".tmp", safeStorage.encryptString(JSON.stringify(next)), { flush: true });
    renameSync(this.file + ".tmp", this.file);
    this.data = next;
  }

  get target() { return this.data.target; }
  get session() { return this.data.session; }
  setTarget(target: Target) { this.persist({ ...this.data, target }); }
  async installation() { return this.data.device; }
  async read() { return this.data.session; }
  async replace(session: Stored) { this.persist({ ...this.data, session }); }

  info() {
    const { target, session, printer, width, labelPrinter, receiptPaperSensor } = this.data;
    return { target, canResume: !!session, printer, width: width ?? 80, labelPrinter, receiptPaperSensor,
      autoDrawer: this.data.autoDrawer === true };
  }

  async setPrinter(printer: string, width: 58 | 80, labelPrinter?: string, sensor?: ReceiptPaperSensor | null, autoDrawer?: boolean) {
    if (!await this.ready) throw Error("Check protected storage.");
    // Older receipt-only callers omit the third argument. Only an explicit
    // empty selection clears the saved label queue.
    const label = labelPrinter === undefined ? this.data.labelPrinter : labelPrinter;
    if (!printer.trim() || (width !== 58 && width !== 80)) throw Error("Check the receipt printer and width.");
    if (label !== undefined && label !== "" && !distinctPrinters(printer, label)) {
      throw Error("Choose separate receipt and label printers.");
    }
    // An older caller can preserve an existing opt-in on this exact queue.
    // Changing queues always drops that binding unless explicitly set anew.
    const binding = sensor === undefined && printer === this.data.printer ? this.data.receiptPaperSensor : sensor;
    const checked = receiptPaperSensor.nullish().parse(binding);
    if (checked && checked.queue !== printer) throw Error("Check the receipt paper sensor assignment.");
    this.persist({ ...this.data, printer, width, labelPrinter: label || undefined, receiptPaperSensor: checked ?? undefined,
      autoDrawer: autoDrawer ?? (printer === this.data.printer && this.data.autoDrawer === true) });
  }
}
