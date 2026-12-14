import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useSearchParams } from "react-router";
import { useSessionStore } from "@/auth/sessionStore";
import { usePermissions } from "@/hooks/usePermissions";
import { getErrorMessage } from "@/utils/getErrorMessage";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Badge } from "@/components/ui/badge.js";
import { Skeleton } from "@/components/ui/skeleton.js";
import { toast } from "@/components/ui/toast.js";
import axios from "../../../api/axios.js";
import { isAxiosError } from "axios";
import { ManagerApprovalDialog } from "@/features/cashRegisters/components/ManagerApprovalDialog";
import type { LookupMatch } from "@/features/barcodes/barcode.api.js";
import { useBarcodeScanner } from "@/features/barcodes/scanning/useBarcodeScanner.js";
import { BarcodeScannerInput } from "@/features/barcodes/scanning/BarcodeScannerInput.js";
import { BarcodeScanFeedback } from "@/features/barcodes/scanning/BarcodeScanFeedback.js";

const tkCount = (n: number) => (n > 0 ? `+${n}` : `${n}`);

interface CountSession {
  id: number;
  status: string;
  note: string | null;
  createdAt: string;
  completedAt: string | null;
}

interface CountLine {
  id: number;
  variantId: number;
  productName: string;
  variantName?: string | null | undefined;
  sku: string | null;
  barcode: string | null;
  expectedQuantity: number | null;
  countedQuantity: number | null;
  soldByWeight: boolean;
  trackingType: string;
}

type CountEvidence = { batchNumber?: string; serials?: string; recountReason?: string };
type CountHistory = { id: number; variantId: number; expectedQuantity: number | null; countedQuantity: number;
  countedAt: string; previousId: number | null; batchId: number | null; reason: string | null };

/**
 * Stock-count sessions (Module 2): barcode stocktaking + cycle counting.
 * Count by scanning (barcode/SKU search) or typing; partial counts are
 * fine. The recorded variance applies to the live balance at approval.
 */
export function StockCountPage() {
  const [params, setParams] = useSearchParams();
  const activeLocationId = useSessionStore((state) => state.activeLocationId);
  const businessId = useSessionStore((state) => state.businessId);
  const requestedVariant = Number(params.get("variantId")) || null;
  const requestedLocation = Number(params.get("locationId")) || null;
  const locationMismatch = requestedVariant !== null && requestedLocation !== null && activeLocationId !== requestedLocation;
  const [categoryId, setCategoryId] = useState("");
  const [sampleMode, setSampleMode] = useState<"all" | "random" | "high_value">("all");
  const [sampleSize, setSampleSize] = useState(10);
  const { hasPermission } = usePermissions();
  const categories = useQuery({
    queryKey: ["stock-count", "categories", businessId],
    enabled: businessId !== null && requestedVariant === null,
    queryFn: async ({ signal }) => (await axios.get<{ categories: { id: number; name: string }[] }>("/product/select-options", { signal })).data.categories,
  });
  const [sessions, setSessions] = useState<CountSession[] | null>(null);
  const [activeId, setActiveId] = useState<number | null>(null);
  const [detail, setDetail] = useState<{
    lines: CountLine[];
    counted: number;
    total: number;
    status: string;
    history: CountHistory[];
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [counts, setCounts] = useState<Record<number, string>>({});
  const [evidence, setEvidence] = useState<Record<number, CountEvidence>>({});
  const [blindCount, setBlindCount] = useState(false);
  const [approvalReview, setApprovalReview] = useState<{ sessionId: number; reviewKey: string } | null>(null);

  const loadSessions = useCallback(async () => {
    try {
      const res = await axios.get<{ data: CountSession[] }>("/stock-counts");
      setSessions(res.data.data);
    } catch {
      toast.add({ type: "error", description: "Could not load sessions." });
      setSessions([]);
    }
  }, []);

  const loadDetail = useCallback(async (sessionId: number) => {
    try {
      const res = await axios.get<{
        data: { lines: CountLine[]; counted: number; total: number; session: CountSession; history: CountHistory[] };
      }>(`/stock-counts/${sessionId}`);
      setDetail({
        lines: res.data.data.lines,
        counted: res.data.data.counted,
        total: res.data.data.total,
        status: res.data.data.session.status,
        history: res.data.data.history,
      });
      setCounts(
        Object.fromEntries(
          res.data.data.lines
            .filter((l) => l.countedQuantity !== null)
            .map((l) => [l.variantId, String(l.countedQuantity)]),
        ),
      );
      setEvidence({});
    } catch {
      toast.add({ type: "error", description: "Could not load the session." });
    }
  }, []);

  useEffect(() => {
    void loadSessions();
  }, [loadSessions]);

  useEffect(() => {
    if (activeId !== null) void loadDetail(activeId);
  }, [activeId, loadDetail]);

  async function createSession() {
    if (locationMismatch) return;
    setBusy(true);
    try {
      const res = await axios.post<{ data: { sessionId: number } }>(
        "/stock-counts",
        { blind: blindCount, ...(requestedVariant ? { variantIds: [requestedVariant] } : {
          ...(categoryId ? { categoryId: Number(categoryId) } : {}),
          ...(sampleMode !== "all" && { sample: { mode: sampleMode, size: sampleSize } }),
        }) },
      );
      toast.add({
        type: "success",
        description: "Stock count started.",
      });
      await loadSessions();
      setActiveId(res.data.data.sessionId);
      if (requestedVariant) setParams({}, { replace: true });
    } catch (err) {
      toast.add({
        type: "error",
        description:
          getErrorMessage(err),
        priority: "high",
      });
    } finally {
      setBusy(false);
    }
  }

  // Scan/entry handled by the shared scanner service (barcode | SKU |
  // server alias resolution). Each scan counts ONE physical unit into the
  // working count — expected stock is display-only until approval applies
  // the corrections (counted − CURRENT stock) server-side.
  const handleResolved = useCallback((match: LookupMatch) => {
    const line = detail?.lines.find((l) => l.variantId === match.variantId);
    if (!detail) {
      throw new Error("Open a count session first.");
    }
    if (!line) {
      throw new Error(
        `${match.productName} has no line in this count session.`,
      );
    }
    if (detail.status !== "open") {
      throw new Error("This count session is closed.");
    }
    if (line.soldByWeight) throw new Error("Enter the measured weight for this variant.");
    setCounts((c) => {
      const current = Number.parseInt(c[line.variantId] ?? "", 10);
      const next = (Number.isFinite(current) ? current : 0) + 1;
      return { ...c, [line.variantId]: String(next) };
    });
  }, [detail]);

  const { scanner, state: scanState } = useBarcodeScanner({
    capture: "window",
    enabled: detail?.status === "open",
    onResolve: handleResolved,
  });

  const lastScanMatch =
    scanState.last &&
    (scanState.last.status === "resolved" ||
      scanState.last.status === "duplicate")
      ? scanState.last.match
      : undefined;
  const scannedLine = lastScanMatch
    ? (detail?.lines.find((l) => l.variantId === lastScanMatch.variantId) ??
      null)
    : null;

  const addToCount = useCallback((variantId: number) => {
    setCounts((c) => {
      const current = Number.parseInt(c[variantId] ?? "", 10);
      const next = (Number.isFinite(current) ? current : 0) + 1;
      return { ...c, [variantId]: String(next) };
    });
  }, []);

  // Scan outcome → toast (spec §16: never silently ignore failed scans).
  const lastHandledEventId = useRef(0);
  useEffect(() => {
    const event = scanState.last;
    if (!event || event.id <= lastHandledEventId.current) return;
    lastHandledEventId.current = event.id;
    if (event.status === "not_found") {
      toast.add({
        type: "error",
        description: "No product matches that barcode.",
      });
    } else if (event.status === "ambiguous") {
      toast.add({
        type: "error",
        description:
          event.detail ?? "That barcode matches more than one product.",
        priority: "high",
      });
    } else if (event.status === "error") {
      toast.add({
        type: "error",
        description: event.detail ?? "Scan failed.",
        priority: "high",
      });
    }
  }, [scanState.last]);

  async function submitCounts() {
    if (activeId === null || !detail) return;
    const entries = detail.lines.flatMap((line) => {
      const raw = counts[line.variantId]?.trim();
      if (!raw) return [];
      const countedQuantity = Number(raw);
      const details = evidence[line.variantId];
      const batchNumber = details?.batchNumber?.trim();
      const recountReason = details?.recountReason?.trim();
      const presentSerials = details?.serials?.split(/[\n,]+/).map((serial) => serial.trim()).filter(Boolean);
      if (line.countedQuantity === countedQuantity && !batchNumber && !recountReason && !presentSerials?.length) return [];
      return [{ variantId: line.variantId, countedQuantity,
        ...(batchNumber && { batchNumber }), ...(recountReason && { recountReason }),
        ...(line.trackingType === "serial" && (presentSerials?.length || countedQuantity === 0) && { presentSerials: presentSerials ?? [] }),
      }];
    });
    if (entries.some(({ countedQuantity }) => !Number.isFinite(countedQuantity) || countedQuantity < 0)) {
      toast.add({ type: "error", description: "Enter valid counted quantities." });
      return;
    }
    if (entries.length === 0) {
      toast.add({
        type: "error",
        description: "Enter at least one counted quantity.",
      });
      return;
    }
    setBusy(true);
    try {
      await axios.post(`/stock-counts/${activeId}/counts`, { counts: entries });
      toast.add({ type: "success", description: "Counts recorded." });
      setCounts({});
      await loadDetail(activeId);
    } catch (err) {
      toast.add({
        type: "error",
        description:
          getErrorMessage(err),
        priority: "high",
      });
    } finally {
      setBusy(false);
    }
  }

  async function approve(sessionId = activeId, approvalToken?: string) {
    if (sessionId === null) return;
    setBusy(true);
    try {
      const res = await axios.post<{
        data: { countedLines: number; adjustmentsApplied: number };
      }>(`/stock-counts/${sessionId}/approve`, approvalToken ? { approvalToken } : {});
      toast.add({
        type: "success",
        description: `Approved — ${res.data.data.adjustmentsApplied} adjustment(s) applied.`,
        priority: "high",
      });
      await loadSessions();
      setActiveId(null);
      setDetail(null);
    } catch (err) {
      if (isAxiosError<{ code?: string; details?: { reviewKey?: string } }>(err)) {
        const response = err.response?.data;
        if (response?.code === "STOCK_ADJUSTMENT_APPROVAL_REQUIRED" && response.details?.reviewKey) {
          setApprovalReview({ sessionId, reviewKey: response.details.reviewKey });
          return;
        }
      }
      toast.add({
        type: "error",
        description:
          getErrorMessage(err),
        priority: "high",
      });
    } finally {
      setBusy(false);
    }
  }

  async function cancelSession() {
    if (activeId === null) return;
    setBusy(true);
    try {
      await axios.post(`/stock-counts/${activeId}/cancel`);
      toast.add({ type: "info", description: "Stock count cancelled." });
      await loadSessions();
      setActiveId(null);
      setDetail(null);
    } catch (err) {
      toast.add({
        type: "error",
        description:
          getErrorMessage(err),
        priority: "high",
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto max-w-5xl space-y-4 p-4">
      {approvalReview && <ManagerApprovalDialog open onOpenChange={(open) => { if (!open) setApprovalReview(null); }}
        opType="inventory.adjustment" opLabel="Approve this count variance" payload={{ reviewKey: approvalReview.reviewKey }}
        onApproved={(token) => { void approve(approvalReview.sessionId, token); }} />}
      <Card>
        <CardHeader className="flex-row flex-wrap items-start justify-between gap-3 space-y-0">
          <div>
            <CardTitle>Stock counts</CardTitle>
            <CardDescription>
              Approval applies the difference recorded when you submit the physical count. You can submit a partial count.
            </CardDescription>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={blindCount} onChange={(event) => setBlindCount(event.target.checked)} />
            Hide expected quantities
          </label>
          {!requestedVariant && !!categories.data?.length && <select aria-label="Count category"
            className="rounded-md border bg-background p-2 text-sm" value={categoryId} onChange={(event) => setCategoryId(event.target.value)}>
            <option value="">All categories</option>
            {categories.data.map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}
          </select>}
          {!requestedVariant && <select aria-label="Count selection"
            className="rounded-md border bg-background p-2 text-sm" value={sampleMode}
            onChange={(event) => setSampleMode(event.target.value as typeof sampleMode)}>
            <option value="all">All matching stock</option>
            <option value="random">Random verification</option>
            {hasPermission("products.view_cost") && <option value="high_value">Highest inventory value</option>}
          </select>}
          {!requestedVariant && sampleMode !== "all" && <Input aria-label="Number of variants" type="number" min={1} max={100}
            className="w-24" value={sampleSize || ""} onChange={(event) => setSampleSize(Number(event.target.value))} />}
          <Button disabled={busy || locationMismatch || (!requestedVariant && sampleMode !== "all" &&
            (!Number.isInteger(sampleSize) || sampleSize < 1 || sampleSize > 100))} onClick={() => void createSession()}>
            New count
          </Button>
        </CardHeader>
        {requestedVariant && <p className="px-6 pb-3 text-sm text-muted-foreground">
          {locationMismatch ? "Switch to the scheduled count’s location before starting." : "A count for the selected scheduled variant will be created."}
        </p>}
        <CardContent>
          {sessions === null ? (
            <Skeleton className="h-24 w-full" />
          ) : sessions.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No stock counts yet.
            </p>
          ) : (
            <div className="space-y-1">
              {sessions.map((session) => (
                <button
                  key={session.id}
                  type="button"
                  className={`flex w-full items-center justify-between rounded-md border p-2 text-left text-sm hover:bg-muted ${
                    activeId === session.id ? "border-primary" : ""
                  }`}
                  onClick={() => setActiveId(session.id)}
                >
                  <span>
                    #{session.id}
                    {session.note ? ` — ${session.note}` : ""}
                  </span>
                  <span className="flex items-center gap-2">
                    <span className="text-xs text-muted-foreground">
                      {new Date(session.createdAt).toLocaleString()}
                    </span>
                    <Badge
                      variant={
                        session.status === "open" ? "default" : "secondary"
                      }
                    >
                      {session.status}
                    </Badge>
                  </span>
                </button>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {detail && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">
              Session #{activeId} — counted {detail.counted}/{detail.total}
            </CardTitle>
            <CardDescription>
              Scan a barcode or search a product, enter what is physically on
              the shelf, then record. Approve to apply the corrections.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {detail.status === "open" && (
              <div className="space-y-2">
                <BarcodeScannerInput
                  scanner={scanner}
                  placeholder="Scan barcode / SKU, or type and press Enter…"
                  aria-label="Scan a product to count it"
                />
                <BarcodeScanFeedback state={scanState} />
              </div>
            )}
            {scannedLine && detail.status === "open" && (
              <div className="rounded-md border border-primary/40 bg-primary/5 p-2 text-sm">
                <span className="font-medium">
                  {scannedLine.variantName || scannedLine.productName}
                </span>{" "}
                {scannedLine.expectedQuantity !== null && <span className="text-muted-foreground">
                  expected {scannedLine.expectedQuantity}
                </span>}
                <Button
                  size="sm"
                  variant="outline"
                  className="ml-2"
                  onClick={() => addToCount(scannedLine.variantId)}
                >
                  Count one more
                </Button>
              </div>
            )}

            <div className="max-h-[45vh] overflow-y-auto rounded-md border">
              <table className="w-full text-sm">
                  <thead className="bg-muted/50 text-left">
                  <tr>
                    <th className="p-2 font-medium">Product</th>
                    <th className="p-2 text-right font-medium">Expected</th>
                    <th className="p-2 text-right font-medium">Counted</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.lines.map((line) => (
                    <tr key={line.id} className="border-t">
                      <td className="p-2">
                        {line.variantName || line.productName}
                        {line.sku && (
                          <span className="ml-1 text-xs text-muted-foreground">
                            {line.sku}
                          </span>
                        )}
                      </td>
                      <td className="p-2 text-right font-mono">
                        {line.expectedQuantity ?? "—"}
                      </td>
                      <td className="p-2 text-right">
                        {detail.status === "open" ? (<div className="space-y-2">
                          <Input
                            type="number"
                            min={0}
                            step={line.soldByWeight ? "0.0001" : "1"}
                            className="ml-auto h-8 w-24 text-right"
                            value={counts[line.variantId] ?? ""}
                            onChange={(e) =>
                              setCounts((c) => ({
                                ...c,
                                [line.variantId]: e.target.value,
                              }))
                            }
                            placeholder="—"
                          />
                          <details className="text-xs text-muted-foreground">
                            <summary className="cursor-pointer">Count evidence</summary>
                            {line.countedQuantity === null && <Input className="mt-1" aria-label="Batch number"
                              placeholder="Batch number (optional)" value={evidence[line.variantId]?.batchNumber ?? ""}
                              onChange={(event) => setEvidence((previous) => ({ ...previous,
                                [line.variantId]: { ...previous[line.variantId], batchNumber: event.target.value },
                              }))} />}
                            {line.trackingType === "serial" && <Input className="mt-1" aria-label="Present serials"
                              placeholder="Present serials, separated by commas" value={evidence[line.variantId]?.serials ?? ""}
                              onChange={(event) => setEvidence((previous) => ({ ...previous,
                                [line.variantId]: { ...previous[line.variantId], serials: event.target.value },
                              }))} />}
                            {line.countedQuantity !== null && <Input className="mt-1" aria-label="Recount reason"
                              placeholder="Reason for authorized recount" value={evidence[line.variantId]?.recountReason ?? ""}
                              onChange={(event) => setEvidence((previous) => ({ ...previous,
                                [line.variantId]: { ...previous[line.variantId], recountReason: event.target.value },
                              }))} />}
                          </details>
                        </div>
                        ) : line.countedQuantity === null ? (
                          <span className="text-muted-foreground">—</span>
                        ) : (
                          <span
                            className={`font-mono ${
                              line.countedQuantity !== line.expectedQuantity
                                ? "text-warning"
                                : ""
                            }`}
                          >
                            {line.countedQuantity} (
                            {tkCount(
                              line.countedQuantity - (line.expectedQuantity ?? line.countedQuantity),
                            )}
                            )
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {!!detail.history?.length && <details className="rounded-md border p-3 text-sm">
              <summary>Observation history</summary>
              <ul className="mt-2 space-y-1">
                {detail.history.map((row) => <li key={row.id}>
                  {detail.lines.find((line) => line.variantId === row.variantId)?.variantName ?? `Variant #${row.variantId}`}
                  {row.previousId ? " · Recount" : " · First count"} · {row.countedQuantity} counted
                  {row.expectedQuantity !== null && ` · ${row.expectedQuantity} expected`}
                  {row.reason && ` · ${row.reason}`}
                </li>)}
              </ul>
            </details>}

            {detail.status === "open" && (
              <div className="flex justify-end gap-2">
                <Button variant="outline" disabled={busy} onClick={() => void cancelSession()}>
                  Cancel session
                </Button>
                <Button variant="outline" disabled={busy} onClick={() => void submitCounts()}>
                  Record counts
                </Button>
                <Button disabled={busy} onClick={() => void approve()}>
                  Approve & apply
                </Button>
              </div>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
