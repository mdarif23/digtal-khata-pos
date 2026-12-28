export type QueueState = "listed"|"paper_out"|"jammed"|"offline"|"attention"|"unknown"|"missing"|"unavailable";
interface QueueSnapshot {
  Name: string;
  State: string;
  Port: string;
  Usb?: "present" | "absent" | "unknown";
  Driver?: string;
  Label?: number | "busy" | "offline" | "unknown" | null;
  Roll?: number | null;
}

export interface ReceiptPaperSensor { queue: string; port: string; usbModel: string }
export function classifyPrinter(status: string): QueueState;
export function rollState(value: unknown): QueueState;
export function classifyQueue(row: QueueSnapshot, sensor?: ReceiptPaperSensor, labelDispatch?: boolean): QueueState;
export function queueCheck(queue?: string, sensor?: ReceiptPaperSensor, labelDispatch?: boolean): {
  script: string;
  timeoutMs: number;
  env: Record<string, string>;
  read(stdout: string): Map<string, QueueState>;
} | null;
