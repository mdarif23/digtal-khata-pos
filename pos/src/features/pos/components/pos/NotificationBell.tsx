import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Skeleton } from "@/components/ui/skeleton.js";
import axios from "@/api/axios";
import { useSessionStore } from "@/auth/sessionStore";
import { usePermissions } from "@/hooks/usePermissions";
import { mySteadfastCodRefundQueuePath, steadfastCodRefundLink } from "@/features/finance/sslcommerzPayouts.api";

/**
 * Notification center bell (Module 14): unread badge refreshed on the
 * realtime `notification.created` signal, panel with the history and
 * read/mute actions. Signals are advisory — the list is refetched through
 * the API.
 */

interface NotificationRow {
  id: number;
  kind: string;
  severity: string;
  title: string;
  body: string | null;
  createdAt: string;
  readAt: string | null;
  payload?: { batchId?: number; payoutId?: number; lineId?: number; saleId?: number; locationId?: number | null; scheduleId?: number; alertId?: number; supplierId?: number; requestId?: number; currentSupplierId?: number; requiredBy?: string | null; cadence?: string;
    period?: { from: string; to: string }; scope?: { kind: string; ids?: number[] };
    lines?: { variantId: number; quantity: number }[] } | null;
}

const pricingAlertLabels = {
  pricing_approval_requested: "Approval requests",
  pricing_schedule_activated: "Schedule activations",
  pricing_schedule_ended: "Schedule endings",
  pricing_schedule_failed: "Schedule failures",
};
const supplierAlertLabels = {
  supplier_risk: "Supplier sourcing and delivery risks",
  procurement_savings_opportunity: "Procurement savings opportunities",
  supplier_quotation_expiry: "Supplier quotation expiry",
  supplier_issue_risk: "Overdue supplier issues",
  supplier_payment_risk: "Overdue supplier payments",
  supplier_credit_risk: "Supplier credit utilization",
};
const inventoryAlertLabels = {
  expiring_inventory: "Batches expiring soon", expired_inventory: "Expired stock", inventory_health: "Inventory health alerts",
};
const notificationPreferenceLabels: Record<string, string> = { ...pricingAlertLabels, ...supplierAlertLabels, ...inventoryAlertLabels,
  loss_prevention_alert: "Loss prevention alerts", cash_flow_risk: "Cash risk alerts", ai_business_review: "Business reviews", ai_sales_alert: "Sales alerts" };

export function NotificationBell({ revision = 0 }: { revision?: number }) {
  const businessId = useSessionStore((state) => state.businessId);
  const userId = useSessionStore((state) => state.user?.id);
  const sessionVersion = useSessionStore((state) => state.version);
  if (!businessId || !userId) return null;
  return <NotificationBellPanel key={`${businessId}:${userId}:${sessionVersion}`} revision={revision} />;
}

function NotificationBellPanel({ revision }: { revision: number }) {
  const { hasPermission } = usePermissions();
  const activeLocationId = useSessionStore((state) => state.activeLocationId);
  const locations = useSessionStore((state) => state.locations);
  const [unread, setUnread] = useState(0);
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<NotificationRow[] | null>(null);
  const [preferences, setPreferences] = useState<{ kind: string; muted: boolean }[]>();
  const [savingPreference, setSavingPreference] = useState(false);
  const [preferenceError, setPreferenceError] = useState("");

  const loadUnread = useCallback(async () => {
    try {
      const res = await axios.get<{ data: { count: number } }>(
        "/notifications/unread-count",
      );
      setUnread(Number(res.data.data.count));
    } catch {
      // Offline — badge just goes stale.
    }
  }, []);

  const loadList = useCallback(async () => {
    try {
      const res = await axios.get<{ data: NotificationRow[] }>("/notifications");
      setRows(res.data.data);
    } catch {
      setRows([]);
    }
  }, []);

  useEffect(() => {
    void loadUnread();
  }, [loadUnread, revision]);

  useEffect(() => {
    if (open) void loadList();
  }, [open, loadList, revision]);

  useEffect(() => {
    const refresh = () => {
      if (document.hidden) return;
      void loadUnread();
      if (open) void loadList();
    };
    const interval = window.setInterval(refresh, 60_000);
    window.addEventListener("focus", refresh);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener("focus", refresh);
    };
  }, [loadUnread, loadList, open]);

  async function markRead(id: number) {
    await axios.post("/notifications/read", { ids: [id] }).catch(() => null);
    await Promise.all([loadUnread(), loadList()]);
  }

  async function markAll() {
    await axios.post("/notifications/read-all").catch(() => null);
    await Promise.all([loadUnread(), loadList()]);
  }

  const canViewInventory = hasPermission("reports.inventory.view");
  const canViewPricing = hasPermission("pricing.history.view") || hasPermission("pricing.product.manage");
  const canViewDetection = hasPermission("audit.view");
  const canViewCashRisk = hasPermission("*");
  const canViewSupplierAlerts = hasPermission("purchases.view");

  async function loadNotificationPreferences() {
    setPreferenceError("");
    try {
      const res = await axios.get<{ data: { kind: string; muted: boolean }[] }>("/notifications/prefs");
      setPreferences(res.data.data.filter(({ kind }) => {
        if (kind === "loss_prevention_alert") return canViewDetection;
        if (kind === "cash_flow_risk") return canViewCashRisk;
        if (kind === "ai_business_review" || kind === "ai_sales_alert") return hasPermission("ai.assistant.use");
        if (Object.hasOwn(inventoryAlertLabels, kind)) return canViewInventory;
        if (Object.hasOwn(pricingAlertLabels, kind)) return canViewPricing;
        if (!canViewSupplierAlerts) return false;
        if (kind === "supplier_risk" || kind === "procurement_savings_opportunity" || kind === "supplier_quotation_expiry") return true;
        if (kind === "supplier_issue_risk") return hasPermission("suppliers.view_issues");
        if (kind === "supplier_payment_risk") return hasPermission("suppliers.view_ledger");
        return kind === "supplier_credit_risk" && hasPermission("suppliers.view_ledger") && hasPermission("suppliers.manage_credit");
      }));
    } catch {
      setPreferenceError("Could not load notification preferences.");
    }
  }

  async function setNotificationPreference(kind: string, muted: boolean) {
    setSavingPreference(true);
    setPreferenceError("");
    try {
      await axios.post("/notifications/prefs", { kind, muted });
      setPreferences((current) => current?.map((pref) => pref.kind === kind ? { ...pref, muted } : pref));
      await Promise.all([loadUnread(), loadList()]);
    } catch {
      setPreferenceError("Could not save the notification preference.");
    } finally {
      setSavingPreference(false);
    }
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={`Notifications${unread > 0 ? ` (${unread} unread)` : ""}`}
        className="relative rounded-md border px-2 py-1 text-sm hover:bg-muted"
      >
        <span aria-hidden="true">🔔</span>
        {unread > 0 && (
          <span aria-hidden="true" className="absolute -right-1.5 -top-1.5">
            <Badge variant="destructive" className="px-1.5 py-0 text-[10px]">
              {unread > 99 ? "99+" : unread}
            </Badge>
          </span>
        )}
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Notifications</DialogTitle>
            <DialogDescription>
              Business alerts and reminders assigned to you.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-wrap justify-end gap-2">
            <Button size="sm" variant="outline" nativeButton={false} render={<Link to={mySteadfastCodRefundQueuePath} />} onClick={() => setOpen(false)}>
              My Follow-ups
            </Button>
            <Button size="sm" variant="outline" onClick={() => void markAll()}>
              Mark all read
            </Button>
          </div>
          {(canViewInventory || canViewPricing || canViewDetection || canViewSupplierAlerts || canViewCashRisk) && <details className="text-sm"
            onToggle={(event) => { if (event.currentTarget.open) void loadNotificationPreferences(); }}>
            <summary className="cursor-pointer text-muted-foreground">Notification preferences</summary>
            <div className="mt-2 space-y-2">
              {preferenceError && <p role="alert" className="text-destructive">{preferenceError}</p>}
              {!preferences && !preferenceError && <p role="status">Loading preferences…</p>}
              {preferences?.map(({ kind, muted }) => <label key={kind} className="flex gap-2">
                <input type="checkbox" checked={!muted} disabled={savingPreference}
                  onChange={(event) => void setNotificationPreference(kind, !event.target.checked)} />
                {notificationPreferenceLabels[kind]}
              </label>)}
            </div>
          </details>}
          {rows === null ? (
            <Skeleton className="h-48 w-full" />
          ) : rows.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              Nothing here — all quiet.
            </p>
          ) : (
            <div className="space-y-1">
              {rows.map((row) => {
                const payload = row.kind === "steadfast_cod_refund_follow_up" ? row.payload : null;
                const refundLink = payload?.payoutId && payload.lineId && hasPermission("finance.reconcile.manage")
                  ? steadfastCodRefundLink(payload.payoutId, payload.lineId) : null;
                const healthLink = ["expired_inventory","expiring_inventory"].includes(row.kind) && row.payload?.locationId && row.payload.batchId
                  ? `/reports?tab=batch-expiry&locationId=${Number(row.payload.locationId)}&batchId=${Number(row.payload.batchId)}`
                  : row.kind === "inventory_health" && row.payload?.locationId
                  ? `/inventory-health?view=alerts&locationId=${row.payload.locationId}` : null;
                const forecastLink = row.kind.startsWith("forecast_") && row.payload?.locationId
                  ? `/inventory-intelligence?monitor=1&locationId=${row.payload.locationId}` : null;
                const pricingLink = hasPermission("pricing.history.view") && row.kind.startsWith("pricing_")
                  ? row.payload?.scheduleId ? "/pricing/schedules" : "/pricing/proposals" : null;
                const detectionLink = row.kind === "loss_prevention_alert" && row.payload?.alertId && canViewDetection
                  ? `/loss-prevention/alerts?alertId=${row.payload.alertId}` : null;
                const supplierAlert = Object.hasOwn(supplierAlertLabels, row.kind);
                const otherLocation = supplierAlert && row.payload?.locationId != null && row.payload.locationId !== activeLocationId
                  ? locations.find((entry) => entry.id === row.payload?.locationId)?.name ?? "the alert location" : null;
                const supplierLink = supplierAlert && row.payload?.supplierId && !otherLocation ? `/procurement/suppliers/${row.payload.supplierId}` : null;
                const savingsPayload = row.kind === "procurement_savings_opportunity" ? row.payload : null;
                const intelligenceLink = !otherLocation && savingsPayload?.currentSupplierId && savingsPayload.lines?.length
                  ? `/suppliers/intelligence?${new URLSearchParams({
                    view: "opportunities", current: String(savingsPayload.currentSupplierId),
                    basket: savingsPayload.lines.map(({ variantId, quantity }) => `${variantId}:${quantity}`).join(","),
                    ...(savingsPayload.requiredBy ? { requiredBy: savingsPayload.requiredBy } : {}),
                  })}` :
                  !otherLocation && row.kind === "supplier_quotation_expiry" && row.payload?.requestId
                    ? `/procurement/quotation-requests/${row.payload.requestId}` : null;
                const cashRiskLink = row.kind === "cash_flow_risk" && canViewCashRisk ? "/finance/cash-risk" : null;
                const reviewPeriod = row.payload?.period;
                const reviewScope = row.payload?.scope;
                const reviewLink = ["ai_business_review", "ai_sales_alert"].includes(row.kind) && hasPermission("ai.assistant.use")
                  ? `/ai-assistant?${new URLSearchParams({ review: row.payload?.cadence ?? "daily",
                    ...(reviewPeriod ? { from: reviewPeriod.from, to: reviewPeriod.to } : {}),
                    ...(reviewScope ? { reviewScope: reviewScope.kind === "business" ? "business" : reviewScope.ids?.join(",") ?? "" } : {}) })}` : null;
                const link = reviewLink ?? cashRiskLink ?? detectionLink ?? pricingLink ?? forecastLink ?? healthLink ?? refundLink ?? intelligenceLink ?? supplierLink ?? (payload ? mySteadfastCodRefundQueuePath : null);
                return (
                  <div
                    key={row.id}
                    className={`flex items-start justify-between gap-2 rounded-md border p-2 text-sm ${
                      row.readAt === null ? "border-primary/40" : "opacity-70"
                    }`}
                  >
                    <div>
                      <div className="font-medium">
                        {row.severity === "critical" && "🔴 "}
                        {row.severity === "warning" && "🟠 "}
                        {row.title}
                        {otherLocation && <p className="font-normal text-xs text-muted-foreground">Select {otherLocation} to review this alert.</p>}
                      </div>
                      {row.body && <div className="mt-0.5 text-xs text-muted-foreground">{row.body}</div>}
                      <div className="mt-0.5 text-xs text-muted-foreground">
                        {new Date(row.createdAt).toLocaleString()}
                      </div>
                    </div>
                    <div className="flex shrink-0 flex-col gap-1">
                      {link && <Button size="sm" variant="outline" nativeButton={false} render={<Link to={link} />} onClick={() => {
                        setOpen(false);
                        if (row.readAt === null) void markRead(row.id);
                      }}>{cashRiskLink ? "Review cash risk" : pricingLink ? "Open pricing" : forecastLink ? "View forecast jobs and alerts" : healthLink ? "View inventory alerts" : refundLink ? "Open refund" : intelligenceLink ? "Review procurement alert" : supplierLink ? "Open supplier" : "My Follow-ups"}</Button>}
                      {row.readAt === null && <Button size="sm" variant="ghost" onClick={() => void markRead(row.id)}>Mark read</Button>}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
