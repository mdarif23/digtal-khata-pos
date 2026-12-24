import { useState } from "react";
import { isAxiosError } from "axios";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "@/components/ui/toast";
import { usePermissions } from "@/hooks/usePermissions";
import { formatCurrency, formatDateTime } from "@/lib/format";
import { rotateSteadfastWebhookTokenApi } from "../api/onlineOrders.api";
import { useBookSteadfastOrder, useHandOffCourierOrder, useRefreshSteadfastOrder, useSaveSteadfastCredentials } from "../hooks/useOnlineOrders";
import { printSteadfastLabel } from "../lib/printSteadfastLabel";
import type { OrderDetail, OrderShipment } from "../types/onlineOrders.types";

interface Props {
  order: OrderDetail;
  fulfillmentStatus: string;
  shipment: OrderShipment | null;
  configured: boolean;
  webhookConfigured: boolean;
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

export function SteadfastShipmentActions({ order, fulfillmentStatus, shipment, configured, webhookConfigured, canShip }: Props) {
  const orderId = order.id;
  const { hasPermission } = usePermissions();
  const canConfigure = hasPermission("*");
  const canTrack = hasPermission("orders.manage_shipping");
  const [editing, setEditing] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [secretKey, setSecretKey] = useState("");
  const [webhookOpen, setWebhookOpen] = useState(false);
  const [issuingToken, setIssuingToken] = useState(false);
  const [webhook, setWebhook] = useState<Awaited<ReturnType<typeof rotateSteadfastWebhookTokenApi>> | null>(null);
  const [tokenIssued, setTokenIssued] = useState(false);
  const book = useBookSteadfastOrder();
  const refresh = useRefreshSteadfastOrder();
  const handoff = useHandOffCourierOrder();
  const save = useSaveSteadfastCredentials();
  const linked = shipment?.courierProvider === "steadfast";
  const state = linked ? shipment.courierBookingState : null;
  const ready = fulfillmentStatus === "ready_to_ship";
  const canBook = canShip && configured && ready && (!shipment || state === "rejected");
  const canHandOff = canShip && ready && state === "booked" && shipment?.courierStatus !== "cancelled"
    && !shipment?.courierReturnStatus?.startsWith("cancelled_");
  const canRefresh = canTrack && configured && linked && state !== "rejected";
  const printableShipment = linked && state === "booked" ? shipment : null;
  const hasWebhook = webhookConfigured || tokenIssued;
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
      {canConfigure && configured && <div className="space-y-2">
        <Button type="button" size="sm" variant="outline" disabled={issuingToken} onClick={() => {
          setWebhookOpen(!webhookOpen);
          setWebhook(null);
        }}>
          {webhookOpen ? "Close webhook setup" : "Webhook setup"}
        </Button>
        {webhookOpen && <div className="space-y-2 rounded-md border border-border p-3">
          <p>{hasWebhook ? "A webhook token has been issued." : "Generate a bearer token to register this business’s callback with Steadfast."}</p>
          {hasWebhook && <p>Generating a new token revokes the current token immediately.</p>}
          {webhook ? <div className="space-y-2">
            <p>Save this token now. It’s shown once.</p>
            <div><Label htmlFor="steadfast-callback-url">Callback URL</Label>
              <Input id="steadfast-callback-url" value={webhook.callbackUrl} readOnly onFocus={(event) => event.target.select()} /></div>
            <div><Label htmlFor="steadfast-webhook-token">Bearer token</Label>
              <Input id="steadfast-webhook-token" className="font-mono" value={webhook.token} readOnly onFocus={(event) => event.target.select()} /></div>
          </div> : <Button type="button" size="sm" disabled={issuingToken} onClick={() => {
            setIssuingToken(true);
            void courierAction(async () => {
              const result = await rotateSteadfastWebhookTokenApi();
              setWebhook(result);
              setTokenIssued(true);
            }, "Steadfast webhook token issued").finally(() => setIssuingToken(false));
          }}>{hasWebhook ? "Rotate webhook token" : "Generate webhook token"}</Button>}
        </div>}
      </div>}
      {linked && <div className="space-y-1 text-muted-foreground">
        <p>Merchant invoice <span className="font-mono">{shipment.courierInvoice}</span></p>
        {shipment.courierConsignmentId && <p>Consignment {shipment.courierConsignmentId}</p>}
        {shipment.courierCodAmount != null && <p>Courier COD {formatCurrency(shipment.courierCodAmount)}</p>}
        {state === "booked" && <p>Courier status <span className="capitalize">{shipment.courierStatus?.replaceAll("_", " ") ?? "Booked"}</span>
          {shipment.courierCheckedAt && ` · Checked ${formatDateTime(shipment.courierCheckedAt)}`}</p>}
        {shipment.courierReturnStatus && <p>Courier return <span className="capitalize">{shipment.courierReturnStatus.replaceAll("_", " ")}</span></p>}
        {shipment.courierTrackingMessage && <p>{shipment.courierTrackingMessage}</p>}
        {(shipment.courierStatus === "partial_delivered" || shipment.courierReturnStatus?.endsWith("_received")) &&
          <p>Review the parcel contents before recording returns or COD.</p>}
        {state === "booked" && shipment.trackingNumber && <a className="text-primary underline" href="https://steadfast.com.bd/tracking" target="_blank" rel="noreferrer">Track with Steadfast</a>}
        {state === "booked" && !shipment.trackingNumber && <p>Booking confirmed by invoice. Find the tracking code in the Steadfast merchant portal.</p>}
        {(state === "booking" || state === "review") && <p>Booking confirmation pending. Check the status using the merchant invoice before arranging another shipment.</p>}
        {state === "rejected" && <p>Booking rejected. Check the merchant keys and order delivery details.</p>}
      </div>}
      {(canBook || canRefresh || canHandOff || printableShipment) && <div className="flex flex-wrap gap-2">
        {printableShipment && <Button type="button" size="sm" variant="outline" onClick={() => void courierAction(
          () => printSteadfastLabel(order, printableShipment), "Shipping label opened for printing",
        )}>Print shipping label</Button>}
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
