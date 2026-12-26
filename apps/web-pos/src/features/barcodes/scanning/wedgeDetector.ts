/**
 * Keyboard-wedge scanner detection (shared barcode scanning, Phase D).
 *
 * USB/Bluetooth scanners act as keyboards: a burst of characters typed far
 * faster than any human, ending with Enter. Detection is burst-length +
 * inter-key-delay based and configurable — no hardcoded timing decisions
 * in handler code. Slow Bluetooth scanners can raise maxCharDelayMs.
 */

export interface WedgeDetectorOptions {
  /** Bursts shorter than this are treated as typing. */
  minBarcodeLength?: number;
  /** Max ms between characters before the burst counts as human typing. */
  maxCharDelayMs?: number;
  /** Accept a Tab terminator only in registers configured for keyboard scanners. */
  acceptTab?: boolean;
}

export const WEDGE_DEFAULTS = {
  minBarcodeLength: 4,
  maxCharDelayMs: 50,
} as const;

export type WedgeDecision =
  | { action: "ignore" }
  | { action: "typing" }
  | { action: "scan"; code: string };

export function createWedgeDetector(options: WedgeDetectorOptions = {}) {
  const minLength = options.minBarcodeLength ?? WEDGE_DEFAULTS.minBarcodeLength;
  const maxDelay = options.maxCharDelayMs ?? WEDGE_DEFAULTS.maxCharDelayMs;
  let buffer = "";
  let lastKeyAt = -Infinity;
  let interrupted = false;

  return {
    reset() {
      buffer = "";
      lastKeyAt = -Infinity;
      interrupted = false;
    },
    /**
     * Feed one keydown key; `now` is the event timestamp (DOM high-res
     * clock). Printable characters build the burst, Enter decides it.
     */
    feed(key: string, now: number): WedgeDecision {
      const gap = now - lastKeyAt;
      if (key === "Enter" || (options.acceptTab && key === "Tab")) {
        const code = buffer;
        const complete = !interrupted && gap >= 0 && gap <= maxDelay;
        this.reset();
        if (complete && code.length >= minLength) {
          return { action: "scan", code };
        }
        return { action: "typing" };
      }
      // Modifiers / navigation keys never build a code.
      if (key.length !== 1) {
        this.reset();
        return { action: "ignore" };
      }
      // A radio pause must not turn the trailing digits into a different
      // product. Recover after the terminator or a quiet interval.
      if (gap >= Math.max(300, maxDelay * 3)) this.reset();
      else if (gap > maxDelay || gap < 0) interrupted = true;
      lastKeyAt = now;
      if (buffer.length === 64) interrupted = true;
      if (!interrupted) buffer += key;
      return { action: "typing" };
    },
  };
}

/** True when keyboard events should be left alone (typing contexts). */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (
    target.isContentEditable ||
    target.getAttribute("contenteditable") === "true"
  ) {
    return true;
  }
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}
