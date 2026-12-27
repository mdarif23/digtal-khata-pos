import { useEffect, useMemo, useRef } from "react";
import { useStore } from "zustand";
import {
  createBarcodeScanner,
  type BarcodeScanner,
  type BarcodeScannerOptions,
  type ScanState,
} from "./barcodeScannerService.js";
import {
  createWedgeDetector,
  isEditableTarget,
  type WedgeDetectorOptions,
} from "./wedgeDetector.js";

export interface UseBarcodeScannerOptions extends BarcodeScannerOptions {
  /**
   * "input" (default): scans enter through a focused BarcodeScannerInput.
   * "window": additionally captures keyboard-wedge bursts anywhere on the
   * page — ignored while the user is typing in an editable field, so it
   * never interferes with normal typing or form fields.
   */
  capture?: "input" | "window" | undefined;
  enabled?: boolean | undefined;
  windowBlocked?: (target: EventTarget | null) => boolean;
  /** Wedge tuning (window capture only). */
  wedge?: WedgeDetectorOptions | undefined;
}

export interface UseBarcodeScannerResult {
  scanner: BarcodeScanner;
  state: ScanState;
  handleScan: (raw: string) => void;
}

/**
 * Per-module scanner instance. The service only identifies barcodes —
 * business rules live in the module's `onResolve` handler.
 */
export function useBarcodeScanner(
  options: UseBarcodeScannerOptions,
): UseBarcodeScannerResult {
  const ref = useRef<BarcodeScanner | null>(null);
  if (ref.current === null) {
    ref.current = createBarcodeScanner(options);
  }
  const scanner = ref.current;

  // Handlers close over fresh state every render — keep the instance
  // pointed at the latest options.
  useEffect(() => {
    scanner.setOptions(options);
  });

  const capture = options.capture ?? "input";
  const enabled = options.enabled ?? true;
  // Recreating the detector mid-burst can turn a full barcode into a
  // different product's suffix when the cart or price quote refreshes.
  const minBarcodeLength = options.wedge?.minBarcodeLength;
  const maxCharDelayMs = options.wedge?.maxCharDelayMs;
  const acceptTab = options.wedge?.acceptTab ?? false;
  const windowBlocked = options.windowBlocked;
  useEffect(() => {
    if (capture !== "window" || !enabled) return;
    const wedge = createWedgeDetector({
      ...(minBarcodeLength !== undefined ? { minBarcodeLength } : {}),
      ...(maxCharDelayMs !== undefined ? { maxCharDelayMs } : {}),
      acceptTab,
    });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing ||
          event.ctrlKey || event.metaKey || event.altKey ||
          (event.shiftKey && (event.key === "Tab" || event.key === "Enter"))) {
        wedge.reset();
        return;
      }
      if (isEditableTarget(event.target) || windowBlocked?.(event.target)) {
        // Focused inputs handle their own scanning — never intercept typing.
        wedge.reset();
        return;
      }
      const decision = wedge.feed(event.key, event.timeStamp);
      if (decision.action === "scan") {
        event.preventDefault();
        scanner.handleScan(decision.code);
      }
    };
    const reset = () => wedge.reset();
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("blur", reset);
    window.addEventListener("focusin", reset);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", reset);
      window.removeEventListener("focusin", reset);
    };
  }, [capture, enabled, scanner, minBarcodeLength, maxCharDelayMs, acceptTab, windowBlocked]);

  const state = useStore(scanner);

  return useMemo(
    () => ({
      scanner,
      state,
      handleScan: (raw: string) => scanner.handleScan(raw),
    }),
    [scanner, state],
  );
}
