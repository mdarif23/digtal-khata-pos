import { useState } from "react";
import { isAxiosError } from "axios";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "@/components/ui/toast";
import { usePermissions } from "@/hooks/usePermissions";
import { formatCurrency, formatDateTime } from "@/lib/format";
import { useBookSteadfastOrder, useHandOffCourierOrder, useRefreshSteadfastOrder, useSaveSteadfastCredentials } from "../hooks/useOnlineOrders";
import type { OrderShipment } from "../types/onlineOrders.types";

interface Props {
  orderId: number;
  fulfillmentStatus: string;
  shipment: OrderShipment | null;
  configured: boolean;
  canShip: boolean;
}

async function courierAction(action: () => Promise<void>, success: string) {
  try {
    await action();
    toast.add({ type: "success", title: success });
  } catch (error) {
    const message = isAxiosError<{ message?: string }>(error) ? error.response?.data?.message : undefined;
    toast.add({ type: "error", title: message ?? "The courier action could not be completed." });
  }
}

export function SteadfastShipmentActions({ orderId, fulfillmentStatus, shipment, configured, canShip }: Props) {
  const { hasPermission } = usePermissions();
  const canConfigure = hasPermission("*");
  const canTrack = hasPermission("orders.manage_shipping");
  const [editing, setEditing] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [secretKey, setSecretKey] = useState("");
  const book = useBookSteadfastOrder();
  const refresh = useRefreshSteadfastOrder();
  const handoff = useHandOffCourierOrder();
  const save = useSaveSteadfastCredentials();
  const linked = shipment?.courierProvider === "steadfast";
  const state = linked ? shipment.courierBookingState : null;
  const ready = fulfillmentStatus === "ready_to_ship";
  const canBook = canShip && configured && ready && (!shipment || state === "rejected");
  const canHandOff = canShip && ready && state === "booked" && shipment?.courierStatus !== "cancelled";
  const canRefresh = canTrack && configured && linked && state !== "rejected";
  if (!linked && !ready) return null;
  if (!linked && !canBook && !canConfigure) return null;

  return (
    <div className="space-y-3 border-b border-border px-4 py-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-medium">Steadfast</p>
        {canConfigure && <Button type="button" size="sm" variant="ghost" disabled={save.isPending}
          onClick={() => { setEditing(!editing); setApiKey(""); setSecretKey(""); }}>
          {editing ? "Close setup" : configured ? "Update merchant keys" : "Connect Steadfast"}
        </Button>}
      </div>
      {editing && <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
        event.preventDefault();
        if (save.isPending || !apiKey.trim() || !secretKey.trim()) return;
        void courierAction(async () => {
          await save.mutateAsync({ apiKey: apiKey.trim(), secretKey: secretKey.trim() });
          setApiKey("");
          setSecretKey("");
          setEditing(false);
        }, "Steadfast merchant keys saved");
      }}>
        <div className="space-y-1"><Label htmlFor="steadfast-api-key">API key</Label>
          <Input id="steadfast-api-key" type="password" autoComplete="new-password" required maxLength={512} value={apiKey} onChange={(event) => setApiKey(event.target.value)} /></div>
        <div className="space-y-1"><Label htmlFor="steadfast-secret-key">Secret key</Label>
          <Input id="steadfast-secret-key" type="password" autoComplete="new-password" required maxLength={512} value={secretKey} onChange={(event) => setSecretKey(event.target.value)} /></div>
        <Button type="submit" size="sm" disabled={save.isPending}>Save keys</Button>
      </form>}
      {linked && <div className="space-y-1 text-muted-foreground">
        <p>Merchant invoice <span className="font-mono">{shipment.courierInvoice}</span></p>
        {shipment.courierConsignmentId && <p>Consignment {shipment.courierConsignmentId}</p>}
        {shipment.courierCodAmount != null && <p>Courier COD {formatCurrency(shipment.courierCodAmount)}</p>}
        {state === "booked" && <p>Courier status <span className="capitalize">{shipment.courierStatus?.replaceAll("_", " ") ?? "Booked"}</span>
          {shipment.courierCheckedAt && ` · Checked ${formatDateTime(shipment.courierCheckedAt)}`}</p>}
        {state === "booked" && shipment.trackingNumber && <a className="text-primary underline" href="https://steadfast.com.bd/tracking" target="_blank" rel="noreferrer">Track with Steadfast</a>}
        {state === "booked" && !shipment.trackingNumber && <p>Booking confirmed by invoice. Find the tracking code in the Steadfast merchant portal.</p>}
        {(state === "booking" || state === "review") && <p>Booking confirmation pending. Check the status using the merchant invoice before arranging another shipment.</p>}
        {state === "rejected" && <p>Booking rejected. Check the merchant keys and order delivery details.</p>}
      </div>}
      {(canBook || canRefresh || canHandOff) && <div className="flex flex-wrap gap-2">
        {canBook && <Button type="button" size="sm" disabled={book.isPending} onClick={() => void courierAction(() => book.mutateAsync(orderId), "Steadfast shipment booked")}>
          {book.isPending ? "Booking…" : "Book with Steadfast"}
        </Button>}
        {canRefresh && <Button type="button" size="sm" variant="outline" disabled={refresh.isPending} onClick={() => void courierAction(() => refresh.mutateAsync(orderId), "Courier status checked")}>
          {state === "booked" ? "Refresh tracking" : "Check booking status"}
        </Button>}
        {canHandOff && <Button type="button" size="sm" disabled={handoff.isPending} onClick={() => void courierAction(() => handoff.mutateAsync(orderId), "Courier handoff recorded")}>
          Mark handed to courier
        </Button>}
      </div>}
    </div>
  );
}
