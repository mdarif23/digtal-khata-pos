import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Cloud } from "lucide-react";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Label } from "@/components/ui/label.js";
import { usePermissions } from "@/hooks/usePermissions.js";
import { isAxiosError } from "axios";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { CounterRecovery, CounterHealth } from "@/features/hardware/public/counter-status";
import {destination} from "../../offline/continuity";
import { confirmationState } from "@ezpos/pos-core";
import { useOfflineStore } from "../../offline/offlineStore.js";
import { recoverLegacySale } from "../../offline/db.js";
import api, { bindThisTerminal, getBoundTerminalId } from "../../../../api/axios.js";

/**
 * Register-side offline status (Module 10): an offline pill when the
 * backend is unreachable, a pending-sync counter once transactions are
 * queued, and a dialog with the full synchronization history — recorded,
 * pending, synced (with invoice numbers), and REJECTED (requires manual
 * review). Nothing is ever silently dropped.
 */
export function SyncStatusIndicator() {
  const statusLabel = useTranslation().i18n.language?.startsWith("bn")
    ? "সিঙ্কের অবস্থা" : "Synchronization status";
  const offlineMode = useOfflineStore((s) => s.offlineMode);
  const online = useOfflineStore((s) => s.online);
  const legacyCount = useOfflineStore(s => s.legacyCount);
  const pendingCount = useOfflineStore((s) => s.pendingCount);
  const failedCount = useOfflineStore((s) => s.failedCount);
  const syncing = useOfflineStore((s) => s.syncing);
  const [open, setOpen] = useState(false);

  const isOffline = offlineMode || (!online && pendingCount >= 0);

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="flex items-center gap-1"
        title={statusLabel}
      >
        <CounterHealth compact/>{" "}
        {!isOffline && !syncing && pendingCount === 0 && failedCount === 0 && (
          <Cloud aria-hidden="true" className="size-4 text-muted-foreground" />
        )}
        {legacyCount > 0 && <Badge variant="outline">Unassigned · {legacyCount}</Badge>}{" "}
        {isOffline && (
          <Badge variant="outline" className="border-amber-500 text-amber-600">
            ● Offline mode
          </Badge>
        )}{" "}
        {syncing && <Badge variant="outline">Syncing…</Badge>}{" "}
        {pendingCount > 0 && (
          <Badge variant="outline" className="border-blue-500 text-blue-600">
            Pending sync: {pendingCount}
          </Badge>
        )}{" "}
        {failedCount > 0 && (
          <Badge variant="destructive">Needs review: {failedCount}</Badge>
        )}{" "}
        <span className="sr-only">{statusLabel}</span>
      </button>
      <SyncHistoryDialog open={open} onOpenChange={setOpen} />
    </>
  );
}

function OlderSales({ count, refresh }: { count: number; refresh: () => Promise<void> }) {
  const { hasPermission } = usePermissions();
  const [reference, setReference] = useState("");
  const [amount, setAmount] = useState("");
  const [verified, setVerified] = useState(false);
  const [error, setError] = useState("");
  if (!count) return null;
  const bound = getBoundTerminalId() !== null;
  return <section className="space-y-2 rounded-lg border border-amber-300 p-3 text-sm">
    <h3 className="font-semibold">Unassigned offline records · {count}</h3>
    <p>Automatic sync is paused for older records without a register identity. Keep this browser’s storage intact. Ask the original operator and manager to verify the receipt and register.</p>
    {hasPermission("pos_terminal.manage") && bound && <details>
      <summary className="cursor-pointer font-medium">Match an older sale to this register</summary>
      <p>Use the full copied reference, not the eight-character slip. Contact support if the original record cannot be verified.</p>
      <Label>Full offline reference<Input value={reference} onChange={e => { setReference(e.target.value); setVerified(false); }} /></Label>
      <Label>Receipt total (৳)<Input type="number" min="0.01" step="0.01" value={amount} onChange={e => { setAmount(e.target.value); setVerified(false); }} /></Label>
      <label className="my-2 flex items-start gap-2"><input type="checkbox" checked={verified} onChange={e => setVerified(e.target.checked)} />
        I verified the original destination {destination()}, business, branch, operator and register and checked for an existing payment.
      </label>
      <Button type="button" disabled={!verified || !reference.trim() || !(Number(amount) > 0)} onClick={async () => {
        try {
          await recoverLegacySale(reference.trim(), Number(amount));
          setReference(""); setAmount(""); setVerified(false); setError("");
          await refresh();
        } catch (err) { setError(err instanceof Error ? err.message : "Recovery unavailable."); }
      }}>Move to review</Button>
      {error && <p role="alert">{error}</p>}
    </details>}
  </section>;
}

function SyncHistoryDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const history = useOfflineStore((s) => s.history);
  const log = useOfflineStore((s) => s.log);
  const syncing = useOfflineStore((s) => s.syncing);
  const legacyCount = useOfflineStore(s => s.legacyCount);
  const pendingCount = useOfflineStore((s) => s.pendingCount);
  const failedCount = useOfflineStore((s) => s.failedCount);
  const syncNow = useOfflineStore((s) => s.syncNow);
  const retryFailed = useOfflineStore((s) => s.retryFailed);
  const refresh = useOfflineStore((s) => s.refresh);
  const lastSyncAt = useOfflineStore((s) => s.lastSyncAt);
  const [tick, setTick] = useState(0);

  // TERMINAL_NOT_BOUND remediation: offer the binding right where the stuck
  // sales are, instead of sending the cashier to Settings. The list is the
  // same one the boot-time binding dialog uses (location-scoped, active
  // only); "unavailable" covers the no-permission case the boot dialog has.
  const needsBinding = history.some(
    (entry) =>
      entry.status === "failed" &&
      (entry.errorCode === "TERMINAL_NOT_BOUND" ||
        entry.lastError?.includes("bound terminal")),
  );
  const [bindingOptions, setBindingOptions] = useState<
    { id: number; name: string }[] | "unavailable" | null
  >(null);

  useEffect(() => {
    if (open) void refresh();
  }, [open, refresh, tick]);

  useEffect(() => {
    if (!open || !needsBinding) return;
    let cancelled = false;
    void api
      .get<{
        success: boolean;
        data: { id: number; name: string; status: string }[];
      }>("/terminals")
      .then((res) => {
        if (!cancelled)
          setBindingOptions(
            (res.data.data ?? []).filter((t) => t.status === "active"),
          );
      })
      .catch(() => {
        if (!cancelled) setBindingOptions("unavailable");
      });
    return () => {
      cancelled = true;
    };
  }, [open, needsBinding]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
        <ConflictSection />
        <DialogHeader>
          <DialogTitle>Offline sales & synchronization</DialogTitle>
          <DialogDescription>
            Sales recorded offline are queued here with their own transaction
            IDs. Review rejected entries before retrying.{" "}
            {lastSyncAt
              ? `Last sync: ${new Date(lastSyncAt).toLocaleTimeString()}.`
              : ""}
          </DialogDescription>
        </DialogHeader>
        <CounterHealth/>
        <CounterRecovery/>
        <OlderSales count={legacyCount} refresh={refresh} />
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={syncing || pendingCount === 0}
            onClick={() => void syncNow().then(() => setTick((t) => t + 1))}
          >
            {syncing ? "Syncing…" : "Sync now"}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={syncing || failedCount === 0}
            onClick={() => void retryFailed().then(() => setTick((t) => t + 1))}
          >
            Re-queue reviewed ({failedCount})
          </Button>
        </div>

        {needsBinding ? (
          <div className="rounded-md border border-amber-300 bg-amber-50 p-3">
            <p className="text-sm font-medium text-amber-900">
              {failedCount} sale(s) need this computer bound to a terminal
            </p>
            <p className="mt-1 text-xs text-amber-800">
              Offline sales sync per terminal. If this PC is one of the
              counters below, bind it, then press “Re-queue reviewed”.
            </p>
            {bindingOptions === null ? (
              <p className="mt-2 text-xs text-amber-800">
                Loading terminals…
              </p>
            ) : bindingOptions === "unavailable" ? (
              <p className="mt-2 text-xs text-amber-800">
                Terminal list unavailable — open{" "}
                <a href="/settings/hardware" className="underline">
                  Settings → Hardware
                </a>{" "}
                to bind this computer.
              </p>
            ) : bindingOptions.length === 0 ? (
              <p className="mt-2 text-xs text-amber-800">
                No active terminals at this location yet — pair one in{" "}
                <a href="/settings/hardware" className="underline">
                  Settings → Hardware
                </a>
                .
              </p>
            ) : (
              <div className="mt-2 grid gap-2 sm:grid-cols-2">
                {bindingOptions.map((terminal) => (
                  <Button
                    key={terminal.id}
                    size="sm"
                    variant="outline"
                    onClick={() => bindThisTerminal(terminal.id)}
                  >
                    This is “{terminal.name}”
                  </Button>
                ))}
              </div>
            )}
          </div>
        ) : null}

        <div className="space-y-1">
          {history.length === 0 && (
            <p className="text-sm text-muted-foreground">
              No offline transactions recorded on this device.
            </p>
          )}
          {history.map((entry) => (
            <div
              key={entry.clientSaleId}
              className="rounded-md border p-2 text-sm"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium">
                  {Number.isFinite(entry.summary?.total) ?
                    <>৳{entry.summary.total.toFixed(2)} · {entry.summary.itemCount ?? "—"} item(s)
                      {entry.summary.customerName ? " · "+entry.summary.customerName : ""}</>
                    : "Check original receipt · amount unavailable"}
                </span>
                {entry.status === "pending" && (
                  <Badge variant="outline" className="border-blue-500 text-blue-600">
                    {entry.version !== undefined && entry.version !== 1 ? "Update required" : confirmationState(entry) === "unknown" ? "Awaiting confirmation" : "Pending"}
                  </Badge>
                )}
                {entry.status === "synced" && (
                  <Badge variant="outline" className="border-emerald-600 text-emerald-700">
                    {entry.conflictId != null ? "Applied with review" : "Accepted by server"} {entry.invoiceNumber ?? ""}
                  </Badge>
                )}
                {entry.status === "failed" && (
                  <Badge variant="destructive">Rejected · Review required</Badge>
                )}
              </div>
              <div className="mt-0.5 text-xs text-muted-foreground">
                <span className="break-all">{entry.clientSaleId}</span> · Recorded {new Date(entry.recordedAt).toLocaleString()} ·{" "}
                {entry.attempts} attempt(s)
                {entry.lastError ? ` · ${entry.lastError}` : ""}
              </div>
            </div>
          ))}
        </div>

        {log.length > 0 && (
          <div className="rounded-md border p-2">
            <div className="mb-1 text-xs font-medium text-muted-foreground">
              Event log
            </div>
            <div className="max-h-32 space-y-0.5 overflow-y-auto text-xs text-muted-foreground">
              {log.map((entry, index) => (
                <div key={`${entry.at}-${index}`}>
                  {new Date(entry.at).toLocaleTimeString()} — {entry.detail}
                </div>
              ))}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

interface ConflictRow {
  id: number;
  opType: string;
  reason: string;
  message: string;
  status: string;
  createdAt: string;
  payload?: { recordedFee?: number; currentFee?: number | null; approval?: { approvedFee: number } };
}

const awaitingFeeSettlement = "awaiting_fee_settlement";
type FeeSettlement = { kind: "none" | "cash_refund" | "cash_collection"; amount: number; waitingFor: string | null };

function ConflictSection() {
  const [conflicts, setConflicts] = useState<ConflictRow[] | null>(null);
  const [refresh, setRefresh] = useState(0);
  const lastSyncAt = useOfflineStore((s) => s.lastSyncAt);
  const { hasPermission } = usePermissions();
  const canResolve = hasPermission("pos_terminal.manage");

  useEffect(() => {
    let cancelled = false;
    void api
      .get<{ data: ConflictRow[] }>("/offline/conflicts")
      .then((res) => {
        if (!cancelled) setConflicts(res.data.data ?? []);
      })
      .catch(() => {
        if (!cancelled) setConflicts([]);
      });
    return () => {
      cancelled = true;
    };
  }, [lastSyncAt, refresh]);

  const openConflicts = (conflicts ?? []).filter((c) => c.status === "open" || c.status === awaitingFeeSettlement);
  if (conflicts === null || openConflicts.length === 0) return null;

  return (
    <div className="rounded-lg border border-amber-300 bg-amber-50 p-3">
      <div className="text-sm font-semibold text-amber-900">
        Conflicts needing review ({openConflicts.length})
      </div>
      <div className="mt-2 space-y-2">
        {openConflicts.map((conflict) => (
          <ConflictCard key={conflict.id} conflict={conflict} canResolve={canResolve}
            onSaved={(status) => {
              if (status === awaitingFeeSettlement) {
                setRefresh((value) => value + 1);
              } else {
                setConflicts((rows) => rows?.filter(({ id }) => id !== conflict.id) ?? []);
              }
            }} />
        ))}
      </div>
    </div>
  );
}

function decisionError(error: unknown, fallback: string) {
  return isAxiosError<{ message?: string }>(error) ? error.response?.data?.message ?? fallback : fallback;
}

function ConflictCard({ conflict, canResolve, onSaved }: {
  conflict: ConflictRow;
  canResolve: boolean;
  onSaved: (status?: string) => void;
}) {
  const isDeliveryFee = conflict.reason === "delivery_fee_mismatch";
  const awaitingSettlement = conflict.status === awaitingFeeSettlement;
  const [fee, setFee] = useState(String(conflict.payload?.currentFee ?? ""));
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [settlement, setSettlement] = useState<FeeSettlement | null>(null);
  const [loadingSettlement, setLoadingSettlement] = useState(false);
  const [previewVersion, setPreviewVersion] = useState(0);
  const approvedFee = Number(fee);
  const canAdjust = fee.trim() !== "" && /^\d+(\.\d{1,2})?$/.test(fee)
    && approvedFee <= 99_999_999.99 && approvedFee !== conflict.payload?.recordedFee;
  useEffect(() => {
    if (!awaitingSettlement || !canResolve) return;
    let cancelled = false;
    setLoadingSettlement(true);
    setError(null);
    setSettlement(null);
    void api.get<{ data: FeeSettlement }>(`/offline/conflicts/${conflict.id}/settlement`)
      .then((response) => { if (!cancelled) setSettlement(response.data.data); })
      .catch((err: unknown) => { if (!cancelled) setError(decisionError(err, "Unable to check the settlement.")); })
      .finally(() => { if (!cancelled) setLoadingSettlement(false); });
    return () => { cancelled = true; };
  }, [awaitingSettlement, canResolve, conflict.id, previewVersion]);

  async function resolve(action: "discard" | "keep_original" | "approve_adjustment" | "settle_adjustment") {
    setSaving(true);
    setError(null);
    try {
      const { data } = await api.post<{ data: { status?: string } }>(`/offline/conflicts/${conflict.id}/resolve`, {
        action,
        ...(isDeliveryFee && { reason }),
        ...(action === "approve_adjustment" && { approvedFee }),
        ...(action === "settle_adjustment" && settlement && { settlement: { kind: settlement.kind, amount: settlement.amount } }),
      });
      onSaved(data.data.status);
    } catch (err) {
      setError(decisionError(err, "Unable to save the decision."));
      if (action === "settle_adjustment") setSettlement(null);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-2 rounded-md border border-amber-200 bg-white p-3 text-sm">
      <div className="font-medium">{isDeliveryFee ? "Delivery fee mismatch" : conflict.reason}</div>
      <p className="text-slate-600">{conflict.message}</p>
      {canResolve && isDeliveryFee && (
        <div className="grid gap-2 sm:grid-cols-2">
          {!awaitingSettlement && <div className="space-y-1">
            <Label htmlFor={`approved-delivery-fee-${conflict.id}`}>Approved delivery fee (৳)</Label>
            <Input id={`approved-delivery-fee-${conflict.id}`} type="text" inputMode="decimal" value={fee}
              maxLength={11} onChange={(event) => setFee(event.target.value)} disabled={saving} />
          </div>}
          <div className="space-y-1">
            <Label htmlFor={`delivery-fee-reason-${conflict.id}`}>Decision note (optional)</Label>
            <Input id={`delivery-fee-reason-${conflict.id}`} value={reason} maxLength={500}
              onChange={(event) => setReason(event.target.value)} disabled={saving} />
          </div>
        </div>
      )}
      {awaitingSettlement && (
        <div className="space-y-1">
          <p>Approved delivery fee ৳{conflict.payload?.approval?.approvedFee.toFixed(2)}</p>
          {canResolve && (
            <>
              {loadingSettlement && <p role="status">Checking settlement…</p>}
              {settlement?.waitingFor && <p>{settlement.waitingFor}</p>}
              {settlement && !settlement.waitingFor && settlement.kind !== "none" && (
                <p>{settlement.kind === "cash_refund" ? "Cash to refund" : "Extra cash to collect"} ৳{settlement.amount.toFixed(2)}</p>
              )}
            </>
          )}
        </div>
      )}
      {canResolve && (
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant="outline" disabled={saving}
            onClick={() => void resolve(isDeliveryFee ? "keep_original" : "discard")}>
            {isDeliveryFee ? "Keep original fee" : "Acknowledge"}
          </Button>
          {isDeliveryFee && !awaitingSettlement && (
            <Button type="button" size="sm" disabled={saving || !canAdjust} onClick={() => void resolve("approve_adjustment")}>
              Approve adjustment
            </Button>
          )}
          {awaitingSettlement && (
            <>
              <Button type="button" size="sm" variant="outline" disabled={saving || loadingSettlement}
                onClick={() => setPreviewVersion((value) => value + 1)}>Refresh settlement</Button>
              {settlement && !settlement.waitingFor && (
                <Button type="button" size="sm" disabled={saving}
                  onClick={() => void resolve("settle_adjustment")}>
                  {settlement.kind === "cash_refund" ? "Confirm cash refunded"
                    : settlement.kind === "cash_collection" ? "Confirm extra cash received" : "Settle adjustment"}
                </Button>
              )}
            </>
          )}
        </div>
      )}
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </div>
  );
}
