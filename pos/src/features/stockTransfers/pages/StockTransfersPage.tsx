import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router";
import { createRequestUuid } from "@/lib/createRequestUuid";
import { toast } from "@/components/ui/toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { ArrowRight, Plus, Trash2 } from "lucide-react";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useSessionStore } from "@/auth/sessionStore";
import {
  cancelTransferApi,
  createTransferApi,
  getTransferApi,
  getTransfersApi,
  getVariantOptionsApi,
  receiveTransferApi,
  authorizeTransferApi,
  recordTransferPickApi,
  createTransferReversalApi,
  writeOffTransferExceptionApi,
  recoverTransferExceptionApi,
  getReplenishmentWarehouses,
  shipTransferApi,
  type TransferDetail,
  type TransferListItem,
  type TransferStatus,
  type VariantOption,
} from "../stockTransfers.api";
import {
  extractEntitlementError,
  usePlanUpgradeError,
  type EntitlementErrorInfo,
} from "@/hooks/usePlanUpgrade";
import { PlanUpgradeCard } from "@/components/common/PlanUpgradeCard";
import type { LookupMatch } from "@/features/barcodes/barcode.api";
import { useBarcodeScanner } from "@/features/barcodes/scanning/useBarcodeScanner";
import { BarcodeScannerInput } from "@/features/barcodes/scanning/BarcodeScannerInput";
import { BarcodeScanFeedback } from "@/features/barcodes/scanning/BarcodeScanFeedback";
import { useSellUnits } from "@/features/pos/hooks/useSellUnits";
import { downloadPackingList } from "../transferDocument";
import { TransferExpensesPanel, TransferLanesPanel } from "../TransferPlanningControls";
import { TransferDocumentsPanel } from "../TransferDocumentsPanel";
import { TransferPerformancePanel } from "../TransferPerformancePanel";
import { transferDocumentDate } from "../transferPdf";

const STATUS_LABELS: Record<TransferStatus, string> = {
  draft: "Draft",
  shipped: "Shipped",
  partially_received: "Partially received",
  received: "Received",
  cancelled: "Cancelled",
};

function statusVariant(status: TransferStatus): "default" | "secondary" | "outline" | "destructive" {
  switch (status) {
    case "received":
      return "default";
    case "shipped":
    case "partially_received":
      return "secondary";
    case "cancelled":
      return "destructive";
    default:
      return "outline";
  }
}

interface DraftItem {
  variantId: number | null;
  quantity: string;
  uomConversionId?: number | undefined;
}

const transferQuantity = (value: number) => Math.round(value * 1000) / 1000;
const isTransferQuantity = (value: number) => Number.isFinite(value) && transferQuantity(value) === value && value <= 2_147_483_647;

function TransferUnitSelect({ variantId, value, onChange }: {
  variantId: number | null; value: number | undefined; onChange: (value: number | undefined) => void;
}) {
  const { data } = useSellUnits(variantId);
  if (!data || data.units.length < 2) return null;
  return <select className="max-w-36 rounded-md border bg-background p-2 text-sm" aria-label="Transfer unit"
    value={value ?? ""} onChange={(event) => onChange(event.target.value ? Number(event.target.value) : undefined)}>
    {data.units.map((unit) => <option key={unit.uomConversionId ?? "base"} value={unit.uomConversionId ?? ""}>
      {unit.unitName}{unit.uomConversionId ? ` (${unit.conversionFactor} base units)` : ""}
    </option>)}
  </select>;
}

export function StockTransfersPage() {
  const [params] = useSearchParams();
  const fromHint = Number(params.get("fromLocationId"));
  const toHint = Number(params.get("toLocationId"));
  const variantHint = Number(params.get("variantId"));
  const quantityHint = Number(params.get("quantity"));
  const locations = useSessionStore((state) => state.locations);
  const businessId = useSessionStore((state) => state.businessId);
  const permissions = useSessionStore((state) => state.permissions);
  const [transfers, setTransfers] = useState<TransferListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<unknown>(null);
  // Transfers are plan-gated (multiLocation): a 403 FEATURE_NOT_IN_PLAN gets
  // the shared upgrade card instead of a silent toast. WP-005: the gate also
  // fires from mutation errors — the list route is never gated, so a plan
  // without multiLocation only 403s on create/ship/receive.
  const planGate = usePlanUpgradeError(loadError);
  const [mutationGate, setMutationGate] = useState<EntitlementErrorInfo | null>(
    null,
  );
  const gate = planGate ?? mutationGate;

  const [createOpen, setCreateOpen] = useState(false);
  const [warehouseRequest, setWarehouseRequest] = useState(false);
  const [warehouses, setWarehouses] = useState<{ id: number; name: string }[]>([]);
  const [fromLocationId, setFromLocationId] = useState<string>("");
  const [toLocationId, setToLocationId] = useState<string>("");
  const [notes, setNotes] = useState("");
  const [items, setItems] = useState<DraftItem[]>([
    { variantId: null, quantity: "1" },
  ]);
  const [variantOptions, setVariantOptions] = useState<VariantOption[]>([]);
  const [saving, setSaving] = useState(false);
  const createRequest = useRef<{ signature: string; id: string } | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const [detail, setDetail] = useState<TransferDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [shipmentId, setShipmentId] = useState<number | undefined>();
  const [dispatchQuantities, setDispatchQuantities] = useState<Record<number, string>>({});
  const [pickSelections, setPickSelections] = useState<Record<number, { batchId?: string; serials?: string }>>({});
  const [packageCount, setPackageCount] = useState("");
  const [packageReference, setPackageReference] = useState("");
  const [shipmentWeight, setShipmentWeight] = useState("");
  const [reversalQuantities, setReversalQuantities] = useState<Record<number, string>>({});
  const [reversalReason, setReversalReason] = useState("");
  const reversalRequest = useRef<{ signature: string; id: string } | null>(null);
  const [approveQuantities, setApproveQuantities] = useState<Record<number, string>>({});
  const [receivedSerials, setReceivedSerials] = useState<Record<number, string>>({});
  const [writeOffReasons, setWriteOffReasons] = useState<Record<number, string>>({});
  const [expectedDate, setExpectedDate] = useState("");
  const shipmentRequest = useRef<{ signature: string; id: string } | null>(null);
  const [receiveQuantities, setReceiveQuantities] = useState<
    Record<number, string>
  >({});

  // Phase 4 (Feature 17): per-item shortfall reasons + explicit close-short.
  const [shortfallReasons, setShortfallReasons] = useState<Record<number, string>>({});
  const [dispositions, setDispositions] = useState<Record<number, { damaged?: string; returned?: string; serials?: string }>>({});
  const receiptRequest = useRef<{ signature: string; id: string } | null>(null);
  const [showShortfallReasons, setShowShortfallReasons] = useState(false);
  const [acting, setActing] = useState(false);
  const openShipments = detail?.shipments.filter((shipment) => shipment.lines.some((line) => line.outstanding > 0)) ?? [];
  const selectedShipment = openShipments.find((shipment) => shipment.id === shipmentId) ?? openShipments[0];
  const receivingItems = (detail?.items ?? []).map((item) => ({
    ...item,
    pendingSerials: selectedShipment?.lines.find((line) => line.itemId === item.id)?.serialNumbers ?? [],
    outstanding: detail?.shipments.length ? selectedShipment?.lines.find((line) => line.itemId === item.id)?.outstanding ?? 0
      : item.quantityShipped - item.quantityReceived,
  }));

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await getTransfersApi();
      setTransfers(data);
      setLoadError(null);
    } catch (error) {
      setLoadError(error);
      toast.add({ title: "Unable to load transfers", type: "error" });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!createOpen || !warehouseRequest || !toLocationId) return;
    const controller = new AbortController();
    void getReplenishmentWarehouses(Number(toLocationId), controller.signal).then((result) => {
      if (!controller.signal.aborted) setWarehouses(result);
    }).catch(() => {
      if (!controller.signal.aborted) setFormError("Unable to load replenishment warehouses.");
    });
    return () => controller.abort();
  }, [createOpen, warehouseRequest, toLocationId]);

  async function openCreate(useSuggestion = false) {
    setWarehouseRequest(false);
    setWarehouses([]);
    setFormError(null);
    setNotes("");
    setItems([{ variantId: null, quantity: "1" }]);
    if (useSuggestion) {
      setFromLocationId(String(fromHint));
      setToLocationId(String(toHint));
    }
    setCreateOpen(true);
    try {
      const options = variantOptions.length ? variantOptions : await getVariantOptionsApi();
      setVariantOptions(options);
      if (useSuggestion) {
        if (options.some((option) => option.variantId === variantHint)) {
          setItems([{ variantId: variantHint, quantity: String(quantityHint) }]);
        } else {
          setFormError("The suggested variant is unavailable. Choose another item.");
        }
      }
    } catch {
      toast.add({ title: "Unable to load products", type: "error" });
    }
  }

  function extractError(error: unknown, fallback: string): string {
    if (
      typeof error === "object" &&
      error !== null &&
      "response" in error &&
      typeof (error as { response?: { data?: { message?: string } } }).response
        ?.data?.message === "string"
    ) {
      return (error as { response: { data: { message: string } } }).response.data
        .message;
    }
    return fallback;
  }

  /**
   * Module scan handler — the scanner service only IDENTIFIES a barcode;
   * the transfer rule (fill or increment a draft row) lives here. Scanning
   * never ships or moves stock — the draft is confirmed manually.
   */
  const handleResolved = (match: LookupMatch) => {
    setItems((prev) => {
      const existingIndex = prev.findIndex(
        (item) => item.variantId === match.variantId && item.uomConversionId === undefined,
      );
      if (existingIndex >= 0) {
        return prev.map((item, i) =>
          i === existingIndex
            ? { ...item, quantity: String((Number(item.quantity) || 0) + 1) }
            : item,
        );
      }
      // Fill the untouched default row before appending a new one.
      const emptyIndex = prev.findIndex((item) => item.variantId === null);
      if (emptyIndex >= 0) {
        return prev.map((item, i) =>
          i === emptyIndex ? { ...item, variantId: match.variantId } : item,
        );
      }
      return [...prev, { variantId: match.variantId, quantity: "1" }];
    });
  };

  // Wedge capture only while the draft dialog is up; the scan box inside
  // the dialog covers scans typed while an input holds focus.
  const { scanner, state: scanState } = useBarcodeScanner({
    capture: "window",
    enabled: createOpen,
    onResolve: handleResolved,
  });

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

  async function handleCreate() {
    setFormError(null);
    if (fromLocationId === "" || toLocationId === "") {
      setFormError("Choose both source and destination locations.");
      return;
    }
    if (fromLocationId === toLocationId) {
      setFormError("Source and destination must be different locations.");
      return;
    }
    const payloadItems: Parameters<typeof createTransferApi>[0]["items"] = [];
    for (const item of items) {
      if (item.variantId === null) {
        setFormError("Select a product for every row.");
        return;
      }
      const quantity = Number(item.quantity);
      if (!isTransferQuantity(quantity) || quantity <= 0) {
        setFormError("Enter positive quantities with up to three decimal places.");
        return;
      }
      payloadItems.push({ variantId: item.variantId, quantity, ...(item.uomConversionId && { uomConversionId: item.uomConversionId }) });
    }
    setSaving(true);
    try {
      const payload = {
        fromLocationId: Number(fromLocationId),
        warehouseRequest,
        toLocationId: Number(toLocationId),
        notes: notes.trim() || undefined,
        items: payloadItems,
      };
      const signature = JSON.stringify(payload);
      if (createRequest.current?.signature !== signature) createRequest.current = { signature, id: createRequestUuid() };
      const created = await createTransferApi({ ...payload, requestId: createRequest.current.id });
      createRequest.current = null;
      toast.add({
        title: `Transfer ${created.transferNumber} drafted`,
        type: "success",
      });
      setCreateOpen(false);
      void load();
    } catch (error) {
      const gate = extractEntitlementError(error);
      if (gate) {
        setMutationGate(gate);
        setCreateOpen(false);
        return;
      }
      setFormError(extractError(error, "Unable to create the transfer."));
    } finally {
      setSaving(false);
    }
  }

  async function openDetail(id: number) {
    setDetailLoading(true);
    try {
      const data = await getTransferApi(id);
      setDetail(data);
      setShipmentId(undefined);
      setDispatchQuantities({});
      setPickSelections({});
      setPackageCount(data.pendingPick?.packages?.toString() ?? "");
      setPackageReference(data.pendingPick?.packageReference ?? "");
      setShipmentWeight(data.pendingPick?.shipmentWeight?.toString() ?? "");
      setReversalQuantities({});
      setReversalReason("");
      setApproveQuantities({});
      setReceivedSerials({});
      setWriteOffReasons({});
      setExpectedDate("");
      const initial: Record<number, string> = {};
      for (const item of data.items) {
        if (data.shipments.length === 0) initial[item.id] = String(item.quantityShipped - item.quantityReceived);
      }
      setReceiveQuantities(initial);
      setShortfallReasons({});
      setDispositions({});
    } catch {
      toast.add({ title: "Unable to load the transfer", type: "error" });
    } finally {
      setDetailLoading(false);
    }
  }

  async function act(
    action: () => Promise<TransferDetail>,
    successTitle: string,
  ) {
    setActing(true);
    try {
      const updated = await action();
      toast.add({ title: successTitle, type: "success" });
      setDetail(updated);
      void load();
      return updated;
    } catch (error) {
      // WP-005: a plan-gated mutation renders the upgrade card instead of a
      // toast the user cannot act on.
      const gate = extractEntitlementError(error);
      if (gate) {
        setMutationGate(gate);
        return;
      }
      toast.add({ title: extractError(error, "Action failed."), type: "error" });
    } finally {
      setActing(false);
    }
  }

  function handleApprove() {
    if (!detail) return;
    const lines = detail.items.map((item) => ({ itemId: item.id, requested: item.quantity,
      quantity: Number(approveQuantities[item.id] ?? item.quantity) }));
    if (lines.some((line) => !isTransferQuantity(line.quantity) || line.quantity < 0 || line.quantity > line.requested) ||
        !lines.some((line) => line.quantity > 0)) {
      toast.add({ title: "Approve quantities within the request.", type: "error" });
      return;
    }
    const items = lines.filter((line) => line.quantity > 0).map(({ itemId, quantity }) => ({ itemId, quantity }));
    void act(() => authorizeTransferApi(detail.id, items), "Stock reserved for transfer");
  }

  function dispatchLines() {
    if (!detail) return;
    const lines = detail.items.filter((item) => item.quantityReserved > 0).map((item) => ({
      itemId: item.id,
      quantity: Number(dispatchQuantities[item.id] ?? (detail.pendingPick ? detail.pendingPick.items.find((line) => line.itemId === item.id)?.quantity ?? 0 : item.quantityReserved)),
      reserved: item.quantityReserved,
    }));
    if (lines.some((line) => !isTransferQuantity(line.quantity) || line.quantity < 0 || line.quantity > line.reserved) ||
        !lines.some((line) => line.quantity > 0)) {
      toast.add({ title: "Enter quantities within the reserved stock.", type: "error" });
      return;
    }
    return lines.filter((line) => line.quantity > 0).map(({ itemId, quantity }) => ({ itemId, quantity }));
  }

  async function handlePick() {
    const items = dispatchLines();
    if (!detail || !items) return;
    const lines = items.map((item) => {
      const selection = pickSelections[item.itemId];
      const serials = selection?.serials?.split(/[\n,]+/).map((serial) => serial.trim()).filter(Boolean);
      return { ...item, ...(selection?.batchId && { batchId: Number(selection.batchId) }), ...(serials?.length && { serials }) };
    });
    await act(() => recordTransferPickApi(detail.id, { items: lines,
      ...(packageCount && { packages: Number(packageCount) }), ...(packageReference.trim() && { packageReference: packageReference.trim() }),
      ...(shipmentWeight && { shipmentWeight: Number(shipmentWeight) }),
    }), "Pick confirmed");
  }

  async function handleDispatch() {
    const items = dispatchLines();
    if (!detail || !items) return;
    const shipment = { items, ...(detail.pendingPick && { pickId: detail.pendingPick.id }), ...(expectedDate && { expectedDate }) };
    const signature = JSON.stringify({ transferId: detail.id, shipment });
    if (shipmentRequest.current?.signature !== signature) shipmentRequest.current = { signature, id: createRequestUuid() };
    const requestId = shipmentRequest.current.id;
    const updated = await act(() => shipTransferApi(detail.id, { ...shipment, requestId }), "Shipment dispatched");
    if (updated) {
      shipmentRequest.current = null;
      setDispatchQuantities({});
      setPickSelections({});
      setPackageCount("");
      setPackageReference("");
      setShipmentWeight("");
      setReceiveQuantities({});
    }
  }

  async function handleReversal() {
    if (!detail) return;
    const lines = detail.items.map((item) => ({ itemId: item.id, limit: item.quantityReceived,
      quantity: Number(reversalQuantities[item.id] ?? 0) }));
    const reason = reversalReason.trim();
    if (reason.length < 3 || lines.some((line) => !isTransferQuantity(line.quantity) || line.quantity < 0 || line.quantity > line.limit)
      || !lines.some((line) => line.quantity > 0)) {
      toast.add({ title: "Select received quantities and enter a reversal reason.", type: "error" });
      return;
    }
    const items = lines.filter((line) => line.quantity > 0).map(({ itemId, quantity }) => ({ itemId, quantity }));
    const signature = JSON.stringify({ id: detail.id, reason, items });
    if (reversalRequest.current?.signature !== signature) reversalRequest.current = { signature, id: createRequestUuid() };
    const requestId = reversalRequest.current.id;
    if (await act(() => createTransferReversalApi(detail.id, { requestId, reason, items }), "Linked reversal draft created")) {
      reversalRequest.current = null;
      setReversalQuantities({});
      setReversalReason("");
    }
  }

  async function handleReceive(forceComplete = false) {
    if (!detail) return;
    const payload: NonNullable<Parameters<typeof receiveTransferApi>[1]> = [];
    const reasons: Record<string, string> = {};
    let hasShortfall = false;
    for (const item of receivingItems) {
      const outstanding = item.outstanding;
      if (outstanding <= 0) continue;
      const raw = receiveQuantities[item.id] ?? String(outstanding);
      const quantity = Number(raw);
      const damaged = forceComplete ? Number(dispositions[item.id]?.damaged ?? 0) : 0;
      const returned = forceComplete ? Number(dispositions[item.id]?.returned ?? 0) : 0;
      if ([quantity, damaged, returned].some((value) => !isTransferQuantity(value) || value < 0) ||
          transferQuantity(quantity + damaged + returned) > outstanding) {
        toast.add({
          title: "Enter quantities up to the outstanding units on each line.",
          type: "error",
        });
        return;
      }
      const dispositionSerials = dispositions[item.id]?.serials?.split(/[\n,]+/).map((serial) => serial.trim()).filter(Boolean);
      const scanned = receivedSerials[item.id]?.split(/[\n,]+/).map((serial) => serial.trim()).filter(Boolean);
      if (quantity > 0 || forceComplete) payload.push({ itemId: item.id, quantity, expectedReceived: item.quantityReceived,
        ...(damaged && { damaged }), ...(returned && { returned }),
        ...(scanned?.length && { receivedSerials: scanned }),
        ...(forceComplete && dispositionSerials?.length && { dispositionSerials }) });
      // Phase 4 (Feature 17): shortfall reason captured per item — recorded
      // as an explicit discrepancy when the transfer closes short.
      const shortfall = outstanding - quantity;
      if (shortfall > 0) {
        hasShortfall = true;
        const reason = shortfallReasons[item.id]?.trim();
        if (reason) reasons[String(item.id)] = reason;
      }
    }
    const signature = JSON.stringify({ transferId: detail.id, shipmentId: selectedShipment?.id, payload, reasons, forceComplete });
    if (receiptRequest.current?.signature !== signature) receiptRequest.current = { signature, id: createRequestUuid() };
    const requestId = receiptRequest.current.id;
    const completed = await act(
      () =>
        receiveTransferApi(detail.id, payload, {
          ...(hasShortfall ? { reasons } : {}),
          forceComplete,
          requestId,
          ...(selectedShipment && { shipmentId: selectedShipment.id }),
        }),
      hasShortfall
        ? (forceComplete ? "Transfer closed with recorded discrepancies" : "Partial receipt recorded")
        : "Transfer received",
    );
    if (completed) {
      receiptRequest.current = null;
      setReceiveQuantities(completed.shipments.length ? {} : Object.fromEntries(completed.items.map((item) => [
        item.id, String(item.quantityShipped - item.quantityReceived),
      ])));
      setShowShortfallReasons(false);
      setShortfallReasons({});
      setDispositions({});
      setReceivedSerials({});
    }
  }

  const activeLocations = useMemo(
    () => locations.filter((l) => l.status === "active"),
    [locations],
  );
  const sourceLocations = warehouseRequest ? warehouses : activeLocations;

  return (
    <div className="flex flex-1 flex-col gap-4 p-4 lg:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Stock Transfers</h1>
          <p className="text-sm text-muted-foreground">
            Move stock between locations. Shipped stock is in transit until it
            is received.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {fromHint !== toHint && activeLocations.some((row) => row.id === fromHint) &&
            activeLocations.some((row) => row.id === toHint) && Number.isSafeInteger(variantHint) && variantHint > 0 &&
            isTransferQuantity(quantityHint) && quantityHint > 0 &&
            <Button variant="outline" onClick={() => void openCreate(true)}>Review suggested transfer</Button>}
          <Button onClick={() => void openCreate()} disabled={Boolean(gate)}><Plus /> New transfer</Button>
        </div>
      </div>

      {(permissions.includes("*") || (permissions.includes("locations.manage") && permissions.includes("products.view_cost"))) &&
        <TransferLanesPanel businessId={businessId} locations={activeLocations} />}
      <TransferPerformancePanel businessId={businessId} />
      <div className="rounded-lg border bg-background">
        {gate ? (
          <div className="p-4">
            <PlanUpgradeCard
              gate={gate}
              featureLabel="Stock transfers"
            />
          </div>
        ) : null}
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Number</TableHead>
              <TableHead>Route</TableHead>
              <TableHead>Items</TableHead>
              <TableHead>Qty</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading ? (
              <TableRow>
                <TableCell colSpan={6} className="py-8 text-center text-muted-foreground">
                  Loading transfers…
                </TableCell>
              </TableRow>
            ) : transfers.length === 0 ? (
              <TableRow>
                <TableCell colSpan={6} className="py-8 text-center text-muted-foreground">
                  No transfers yet.
                </TableCell>
              </TableRow>
            ) : (
              transfers.map((transfer) => (
                <TableRow key={transfer.id}>
                  <TableCell className="font-medium">
                    {transfer.transferNumber}
                  </TableCell>
                  <TableCell>
                    <span className="inline-flex items-center gap-1.5 text-sm">
                      {transfer.fromLocationName}
                      <ArrowRight className="size-3.5 text-muted-foreground" />
                      {transfer.toLocationName}
                    </span>
                  </TableCell>
                  <TableCell>{transfer.itemCount}</TableCell>
                  <TableCell>{transfer.totalQuantity}</TableCell>
                  <TableCell>
                    <Badge variant={statusVariant(transfer.status)}>
                      {STATUS_LABELS[transfer.status]}
                    </Badge>
                    {transfer.inTransit > 0 && <span className="mt-1 block text-xs text-muted-foreground">{transfer.inTransit} units in transit</span>}
                    {transfer.delayedShipments > 0 && <span className="block text-xs text-destructive">{transfer.delayedShipments} overdue</span>}
                    {transfer.unresolvedExceptions > 0 && <span className="block text-xs text-destructive">{transfer.unresolvedExceptions} unresolved exceptions</span>}
                  </TableCell>
                  <TableCell className="text-right">
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => void openDetail(transfer.id)}
                    >
                      View
                    </Button>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>

      {/* Create dialog */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>New stock transfer</DialogTitle>
            <DialogDescription>
              The transfer starts as a draft — stock moves when you ship it.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-3">
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={warehouseRequest} onChange={(event) => {
                setWarehouseRequest(event.target.checked);
                setFromLocationId("");
                setWarehouses([]);
                setFormError(null);
              }} /> Request replenishment from a warehouse
            </label>
            <div className="grid grid-cols-2 gap-3">
              <div className="grid gap-1.5">
                <Label>From</Label>
                <Select
                  value={fromLocationId || undefined}
                  onValueChange={(value) => setFromLocationId(value ?? "")}
                  // Base UI renders Select.Value as the RAW selected value
                  // unless the root knows the value->label mapping.
                  items={sourceLocations.map((location) => ({
                    value: String(location.id),
                    label: location.name,
                  }))}
                >
                  <SelectTrigger className="w-full">
                    <SelectValue placeholder={warehouseRequest && !toLocationId ? "Choose destination first" : "Source location"} />
                  </SelectTrigger>
                  <SelectContent>
                    {sourceLocations.map((location) => (
                      <SelectItem key={location.id} value={String(location.id)}>
                        {location.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="grid gap-1.5">
                <Label>To</Label>
                <Select
                  value={toLocationId || undefined}
                  onValueChange={(value) => {
                    setToLocationId(value ?? "");
                    if (warehouseRequest) {
                      setWarehouses([]);
                      setFromLocationId("");
                    }
                  }}
                  items={activeLocations.map((location) => ({
                    value: String(location.id),
                    label: location.name,
                  }))}
                >
                  <SelectTrigger className="w-full">
                    <SelectValue placeholder="Destination location" />
                  </SelectTrigger>
                  <SelectContent>
                    {activeLocations.map((location) => (
                      <SelectItem key={location.id} value={String(location.id)}>
                        {location.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="grid gap-2">
              <Label>Items</Label>
              <div className="space-y-1 rounded-lg border bg-muted/30 p-2">
                <BarcodeScannerInput
                  scanner={scanner}
                  placeholder="Scan a barcode to add it to the draft…"
                  aria-label="Scan barcode to add a transfer item"
                />
                <BarcodeScanFeedback state={scanState} />
              </div>
              {items.map((item, index) => (
                <div key={index} className="flex items-center gap-2">
                  <Select
                    value={item.variantId !== null ? String(item.variantId) : undefined}
                    onValueChange={(value) =>
                      setItems((prev) =>
                        prev.map((entry, i) =>
                          i === index
                            ? { ...entry, variantId: value ? Number(value) : null, uomConversionId: undefined }
                            : entry,
                        ),
                      )
                    }
                    items={variantOptions.map((option) => ({
                      value: String(option.variantId),
                      label: `${option.label}${option.sku ? ` (${option.sku})` : ""}`,
                    }))}
                  >
                    <SelectTrigger className="flex-1">
                      <SelectValue placeholder="Select product" />
                    </SelectTrigger>
                    <SelectContent>
                      {variantOptions.map((option) => (
                        <SelectItem
                          key={option.variantId}
                          value={String(option.variantId)}
                        >
                          {option.label}
                          {option.sku ? ` (${option.sku})` : ""}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <TransferUnitSelect variantId={item.variantId} value={item.uomConversionId} onChange={(uomConversionId) =>
                    setItems((previous) => previous.map((entry, i) => i === index ? { ...entry, uomConversionId } : entry))} />
                  <Input
                    type="number"
                    min={0.001}
                    step={0.001}
                    aria-label="Requested quantity"
                    className="w-24"
                    value={item.quantity}
                    onChange={(event) =>
                      setItems((prev) =>
                        prev.map((entry, i) =>
                          i === index
                            ? { ...entry, quantity: event.target.value }
                            : entry,
                        ),
                      )
                    }
                  />
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() =>
                      setItems((prev) => prev.filter((_, i) => i !== index))
                    }
                    disabled={items.length === 1}
                  >
                    <Trash2 />
                  </Button>
                </div>
              ))}
              <Button
                variant="outline"
                size="sm"
                className="w-fit"
                onClick={() =>
                  setItems((prev) => [
                    ...prev,
                    { variantId: null, quantity: "1" },
                  ])
                }
              >
                <Plus /> Add row
              </Button>
            </div>

            <div className="grid gap-1.5">
              <Label htmlFor="transfer-notes">Notes (optional)</Label>
              <Input
                id="transfer-notes"
                value={notes}
                onChange={(event) => setNotes(event.target.value)}
              />
            </div>
            {formError ? (
              <p className="text-sm text-destructive">{formError}</p>
            ) : null}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCreateOpen(false)}>
              Cancel
            </Button>
            <Button onClick={() => void handleCreate()} disabled={saving}>
              {saving ? "Creating…" : "Create draft"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Detail / workflow dialog */}
      <Dialog
        open={detail !== null || detailLoading}
        onOpenChange={(open) => !open && setDetail(null)}
      >
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-xl">
          {detail ? (
            <>
              <DialogHeader>
                <DialogTitle className="flex items-center gap-2">
                  {detail.transferNumber}
                  <Badge variant={statusVariant(detail.status)}>
                    {STATUS_LABELS[detail.status]}
                  </Badge>
                </DialogTitle>
                <DialogDescription>
                  {detail.fromLocationName} → {detail.toLocationName}
                  {detail.notes ? ` · ${detail.notes}` : ""}
                </DialogDescription>
              </DialogHeader>
              <TransferDocumentsPanel key={detail.id} transfer={detail} canShare={permissions.includes("*") || permissions.includes("comms.manage")} />
              {detail.reservationExpiresAt && <p className="text-sm text-muted-foreground">
                {detail.readyToShip ? "Reservation expires" : "Reservation expired"} {transferDocumentDate(detail, detail.reservationExpiresAt)}
              </p>}
              {detail.reversalOfTransferId && <Button variant="link" className="justify-self-start px-0"
                onClick={() => void openDetail(detail.reversalOfTransferId!)}>View original transfer</Button>}

              {detail.status === "draft" && !detail.readyToShip && (permissions.includes("*") || permissions.includes("inventory.transfer_approve")) &&
                locations.some((location) => location.id === detail.fromLocationId) && (
                <section className="grid gap-2 rounded-md border p-3" aria-label="Approve and reserve stock">
                  {detail.items.map((item) => <label key={item.id} className="flex items-center justify-between gap-3 text-sm">
                    {item.variantName ?? item.productName} · {item.quantity} requested
                    <Input type="number" min={0} step={item.soldByWeight ? 0.001 : 1} max={item.quantity} className="w-24" value={approveQuantities[item.id] ?? item.quantity}
                      onChange={(event) => setApproveQuantities((prior) => ({ ...prior, [item.id]: event.target.value }))} />
                  </label>)}
                  <Button disabled={acting} onClick={handleApprove}>Approve and reserve</Button>
                </section>
              )}
              {detail.readyToShip && locations.some((location) => location.id === detail.fromLocationId) && (
                <section className="grid gap-2 rounded-md border p-3" aria-label="Dispatch stock">
                  {detail.items.filter((item) => item.quantityReserved > 0).map((item) => (
                    <div key={item.id} className="grid gap-2 text-sm">
                      <label className="flex items-center justify-between gap-3">
                        {item.variantName ?? item.productName} · {item.quantityReserved} reserved
                        <Input type="number" min={0} step={item.soldByWeight ? 0.001 : 1} max={item.quantityReserved} className="w-24"
                          value={dispatchQuantities[item.id] ?? (detail.pendingPick ? detail.pendingPick.items.find((line) => line.itemId === item.id)?.quantity ?? 0 : item.quantityReserved)}
                          onChange={(event) => setDispatchQuantities((previous) => ({ ...previous, [item.id]: event.target.value }))} />
                      </label>
                      <details>
                        <summary className="cursor-pointer text-muted-foreground">Choose a batch or serials</summary>
                        <div className="mt-2 flex gap-2">
                          <Input type="number" min={1} aria-label="Batch ID" placeholder="Batch ID" value={pickSelections[item.id]?.batchId ?? ""}
                            onChange={(event) => setPickSelections((previous) => ({ ...previous, [item.id]: { ...previous[item.id], batchId: event.target.value } }))} />
                          <Input aria-label="Picked serials" placeholder="Serials, comma separated" value={pickSelections[item.id]?.serials ?? ""}
                            onChange={(event) => setPickSelections((previous) => ({ ...previous, [item.id]: { ...previous[item.id], serials: event.target.value } }))} />
                        </div>
                      </details>
                    </div>
                  ))}
                  <div className="grid grid-cols-3 gap-2">
                    <label className="text-sm">Packages<Input type="number" min={1} value={packageCount} onChange={(event) => setPackageCount(event.target.value)} /></label>
                    <label className="text-sm">Reference<Input value={packageReference} onChange={(event) => setPackageReference(event.target.value)} /></label>
                    <label className="text-sm">Weight (kg)<Input type="number" min={0.001} step={0.001} value={shipmentWeight} onChange={(event) => setShipmentWeight(event.target.value)} /></label>
                  </div>
                  <Button variant="outline" disabled={acting} onClick={() => void handlePick()}>Confirm pick</Button>
                  {detail.pendingPick && <Button variant="ghost" onClick={() => downloadPackingList(detail, detail.pendingPick!)}>Download packing list</Button>}
                  <label className="flex items-center justify-between gap-3 text-sm">
                    Expected arrival
                    <Input type="date" className="w-40" value={expectedDate} onChange={(event) => setExpectedDate(event.target.value)} />
                  </label>
                  <Button disabled={acting} onClick={() => void handleDispatch()}>{acting ? "Working…" : "Dispatch shipment"}</Button>
                </section>
              )}
              {detail.shipments.filter((shipment) => shipment.pickManifest).map((shipment) => <Button key={shipment.id} variant="ghost"
                onClick={() => downloadPackingList(detail, shipment.pickManifest!)}>Download shipment {shipment.id} packing list</Button>)}
              {detail.status === "received" && detail.items.some((item) => item.quantityReceived > 0) &&
                (permissions.includes("*") || permissions.includes("inventory.transfer_approve")) &&
                [detail.fromLocationId, detail.toLocationId].every((id) => locations.some((location) => location.id === id)) &&
                <details className="rounded-md border p-3 text-sm">
                  <summary className="cursor-pointer font-medium">Create linked reversal</summary>
                  <div className="mt-2 grid gap-2">
                    {detail.items.filter((item) => item.quantityReceived > 0).map((item) => <label key={item.id} className="flex items-center justify-between gap-2">
                      {item.variantName ?? item.productName} · {item.quantityReceived} received
                      <Input className="w-24" type="number" min={0} max={item.quantityReceived} step={item.soldByWeight ? 0.001 : 1}
                        value={reversalQuantities[item.id] ?? ""} onChange={(event) => setReversalQuantities((previous) => ({ ...previous, [item.id]: event.target.value }))} />
                    </label>)}
                    <Input aria-label="Reversal reason" value={reversalReason} onChange={(event) => setReversalReason(event.target.value)} />
                    <Button variant="outline" disabled={acting} onClick={() => void handleReversal()}>Create reversal draft</Button>
                  </div>
                </details>}
              {!!openShipments.length && <label className="grid gap-1 text-sm">
                Shipment to receive
                <select className="rounded-md border bg-background p-2" value={selectedShipment?.id}
                  onChange={(event) => {
                    setShipmentId(Number(event.target.value));
                    setReceiveQuantities({});
                    setDispositions({});
                    setReceivedSerials({});
                    setShortfallReasons({});
                  }}>
                  {openShipments.map((shipment) => <option key={shipment.id} value={shipment.id}>
                    #{shipment.id} · {shipment.expectedDate ? `Expected ${shipment.expectedDate}` : "Arrival date pending"}
                  </option>)}
                </select>
              </label>}
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Product</TableHead>
                    <TableHead>Requested</TableHead>
                    <TableHead>Shipped</TableHead>
                    {detail.status !== "draft" && detail.status !== "cancelled" ? (
                      <TableHead>Receive now</TableHead>
                    ) : null}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {receivingItems.map((item) => {
                    const { outstanding } = item;
                    return (
                      <TableRow key={item.id}>
                        <TableCell>
                          {item.variantName || item.productName || "—"}
                          {item.sku ? (
                            <span className="block text-xs text-muted-foreground">
                              {item.sku}
                            </span>
                          ) : null}
                        </TableCell>
                        <TableCell>{item.quantity}{item.requestedUnits?.map((unit, index) => (
                          <span key={index} className="block text-xs text-muted-foreground">{unit.quantity} {unit.unit} × {unit.factor}</span>
                        ))}</TableCell>
                        <TableCell>
                          {item.quantityShipped}
                          {item.quantityReceived > 0 ? (
                            <span className="block text-xs text-muted-foreground">
                              {item.quantityReceived} received ·{" "}
                              {outstanding} outstanding on this shipment
                            </span>
                          ) : null}
                        </TableCell>
                        {detail.status !== "draft" &&
                        detail.status !== "cancelled" ? (
                          <TableCell>
                            {outstanding > 0 ? (
                              <Input
                                type="number"
                                step={item.soldByWeight ? 0.001 : 1}
                                min={0}
                                max={outstanding}
                                className="w-20"
                                aria-label={`Receive ${item.variantName ?? item.productName ?? item.id}`}
                                value={receiveQuantities[item.id] ?? String(outstanding)}
                                onChange={(event) =>
                                  setReceiveQuantities((prev) => ({
                                    ...prev,
                                    [item.id]: event.target.value,
                                  }))
                                }
                              />
                            ) : (
                              <span className="text-sm text-muted-foreground">
                                done
                              </span>
                            )}
                          </TableCell>
                        ) : null}
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>

              {locations.some((location) => location.id === detail.toLocationId) && receivingItems.filter((item) => item.pendingSerials.length > 0).map((item) => (
                <label key={item.id} className="grid gap-1 text-sm">
                  Received serials for {item.variantName ?? item.productName}
                  <Input value={receivedSerials[item.id] ?? ""} placeholder="Scan or enter comma-separated serials"
                    onChange={(event) => setReceivedSerials((previous) => ({ ...previous, [item.id]: event.target.value }))}
                    onKeyDown={(event) => {
                      if (event.key !== "Enter") return;
                      event.preventDefault();
                      setReceivedSerials((previous) => ({ ...previous, [item.id]: `${previous[item.id] ?? ""},` }));
                    }} />
                </label>
              ))}

              {detail.exceptions.length > 0 && <section className="grid gap-2 rounded-md border p-3" aria-label="Transfer exceptions">
                {detail.exceptions.map((exception) => <div key={exception.id} className="grid gap-1 text-sm">
                  <p>{exception.quantity} {exception.kind} · {exception.reason}</p>
                  {exception.resolvedAt ? <p className="text-muted-foreground">{exception.resolutionKind === "returned" ? "Restored at source" : exception.resolutionKind === "received" ? "Received" : "Written off"} · {exception.resolution}</p> :
                    (permissions.includes("*") || permissions.includes("inventory.approve_adjustment")) &&
                    [detail.fromLocationId, detail.toLocationId].every((id) => locations.some((location) => location.id === id)) &&
                    <div className="flex flex-wrap gap-2">
                      <Input aria-label="Resolution reason" value={writeOffReasons[exception.id] ?? ""}
                        onChange={(event) => setWriteOffReasons((previous) => ({ ...previous, [exception.id]: event.target.value }))} />
                      <Button variant="destructive" disabled={acting || (writeOffReasons[exception.id]?.trim().length ?? 0) < 3}
                        onClick={() => void act(() => writeOffTransferExceptionApi(detail.id, exception.id, writeOffReasons[exception.id]!), "Transfer loss written off")}>Write off</Button>
                      {exception.kind !== "expired" && (["source", "destination"] as const).map((target) => <Button key={target} variant="outline"
                        disabled={acting || (writeOffReasons[exception.id]?.trim().length ?? 0) < 3}
                        onClick={() => void act(() => recoverTransferExceptionApi(detail.id, exception.id, target, writeOffReasons[exception.id]!), "Transfer stock recovered")}>
                        {target === "source" ? "Restore at source" : "Receive at destination"}
                      </Button>)}
                    </div>}
                </div>)}
              </section>}

              {showShortfallReasons &&
              (detail.status === "shipped" ||
                detail.status === "partially_received") ? (
                <div className="grid gap-2 rounded-md border border-dashed p-3">
                  <p className="text-xs text-muted-foreground">
                    Receiving less than shipped records explicit discrepancies.
                    Add a reason per short line, then “Close with shortfalls”.
                  </p>
                  {receivingItems
                    .filter((item) => item.outstanding > 0)
                    .map((item) => (
                      <div key={item.id} className="grid gap-1">
                        <Label className="text-xs">
                          {item.variantName ?? `Item ${item.id}`} — short by{" "}
                          {item.outstanding}
                        </Label>
                        <Input
                          className="h-8"
                          placeholder="Reason for the difference"
                          value={shortfallReasons[item.id] ?? ""}
                          onChange={(e) =>
                            setShortfallReasons((previous) => ({
                              ...previous,
                              [item.id]: e.target.value,
                            }))
                          }
                        />
                        <div className="grid grid-cols-2 gap-2">
                          <label className="text-xs">Damaged units
                            <Input type="number" min={0} step={item.soldByWeight ? 0.001 : 1} value={dispositions[item.id]?.damaged ?? ""}
                              onChange={(event) => setDispositions((previous) => ({
                                ...previous, [item.id]: { ...previous[item.id], damaged: event.target.value },
                              }))} />
                          </label>
                          <label className="text-xs">Units confirmed back at source
                            <Input type="number" min={0} step={item.soldByWeight ? 0.001 : 1} value={dispositions[item.id]?.returned ?? ""}
                              onChange={(event) => setDispositions((previous) => ({
                                ...previous, [item.id]: { ...previous[item.id], returned: event.target.value },
                              }))} />
                          </label>
                        </div>
                        {!!item.serialNumbers?.length && <label className="text-xs">Unreceived serials (returned first, then damaged, then missing)
                          <Input value={dispositions[item.id]?.serials ?? ""} placeholder="Comma-separated serials"
                            onChange={(event) => setDispositions((previous) => ({
                              ...previous, [item.id]: { ...previous[item.id], serials: event.target.value },
                            }))} />
                        </label>}
                      </div>
                    ))}
                  <Button
                    size="sm"
                    variant="destructive"
                    disabled={acting}
                    onClick={() => void handleReceive(true)}
                  >
                    {acting ? "Closing…" : "Close with shortfalls"}
                  </Button>
                </div>
              ) : null}
              {(permissions.includes("*") || permissions.includes("expenses.view")) &&
                [detail.fromLocationId, detail.toLocationId].every((id) => locations.some((location) => location.id === id)) &&
                <TransferExpensesPanel key={detail.id} transferId={detail.id} canLink={permissions.includes("*") || permissions.includes("expenses.edit")} />}
              {!!detail.receipts?.length && <details className="rounded-md border p-3 text-sm">
                <summary>Receipt history</summary>
                {detail.receipts.map((receipt) => <div key={receipt.id} className="my-2 border-t pt-2">
                  <p className="font-medium">Receipt #{receipt.id}</p>
                  {receipt.lines.map((line) => <p key={line.itemId}>
                    {detail.items.find((item) => item.id === line.itemId)?.variantName ?? `Item ${line.itemId}`} ·
                    { ` ${line.received} received · ${line.damaged} damaged · ${line.missing} missing · ${line.returned} returned` }
                    {line.reason && ` · ${line.reason}`}
                  </p>)}
                </div>)}
              </details>}
              <DialogFooter className="gap-2">
                {(detail.status === "draft" || detail.readyToShip) &&
                  [detail.fromLocationId, detail.toLocationId].every((id) => locations.some((location) => location.id === id)) ? (
                  <>
                    <Button
                      variant="outline"
                      disabled={acting}
                      onClick={() =>
                        void act(
                          () => cancelTransferApi(detail.id),
                          "Transfer cancelled",
                        )
                      }
                    >
                      {detail.status === "draft" ? "Cancel draft" : "Cancel unshipped stock"}
                    </Button>
                  </>
                ) : null}
                {(detail.status === "shipped" || detail.status === "partially_received") &&
                  receivingItems.some((item) => item.outstanding > 0) && locations.some((location) => location.id === detail.toLocationId) ? (
                  <>
                    <Button
                      variant="success"
                      disabled={acting}
                      onClick={() => void handleReceive(false)}
                    >
                      {acting ? "Receiving…" : "Receive"}
                    </Button>
                    <Button
                      variant="outline"
                      disabled={acting}
                      onClick={() => setShowShortfallReasons((v) => !v)}
                    >
                      Close with shortfalls…
                    </Button>
                  </>
                ) : null}
                {detail.status === "received" ||
                detail.status === "cancelled" ? (
                  <span className="text-sm text-muted-foreground">
                    Nothing further to do.
                  </span>
                ) : null}
                {detail.discrepancies && detail.discrepancies.length > 0 ? (
                  <div className="grid gap-1 rounded-md border border-red-200 bg-red-50 p-2 text-xs dark:border-red-900 dark:bg-red-950">
                    <span className="font-medium text-red-700 dark:text-red-400">
                      Recorded discrepancies
                    </span>
                    {detail.discrepancies.map((row) => (
                      <div key={row.id}>
                        {`Item ${row.itemId}: shipped ${row.shippedQty}, received ${row.receivedQty} (short ${row.difference})${row.reason ? ` — ${row.reason}` : ""}`}
                      </div>
                    ))}
                  </div>
                ) : null}
              </DialogFooter>
            </>
          ) : (
            <p className="py-8 text-center text-muted-foreground">Loading…</p>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
