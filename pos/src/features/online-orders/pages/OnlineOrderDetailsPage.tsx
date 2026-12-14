import { createRequestUuid } from "@/lib/createRequestUuid";
import { ParcelEvidence,ServiceUpdates } from "../components/DispatchDesk";
import {WebsiteExchanges} from "../components/WebsiteExchanges";
import {BranchStock} from "../components/StoreOperations";
import { useState } from "react";
import { isAxiosError } from "axios";
import { Link,useLocation, useParams } from "react-router";
import {
  AlertTriangle,
  ArrowLeft,
  PackageOpen,
  Truck,
  UserRound,
} from "lucide-react";
import { toast } from "@/components/ui/toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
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
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { ConfirmDeleteDialog } from "@/components/common/ConfirmDeleteDialog";
import { PageContainer } from "@/components/common/PageContainer";
import { PageHeader } from "@/components/common/PageHeader";
import { Skeleton } from "@/components/ui/skeleton";
import { usePermissions } from "@/hooks/usePermissions";
import { formatCurrency, formatDateTime } from "@/lib/format";
import {
  useAssignOrder,
  useAssignableStaff,
  useCancelOrder,
  useConfirmOrder,
  useConfirmPickup,
  useDeliverOrder,
  useDeliveryFailed,
  useMarkOrderPaid,
  useOnlineOrder,
  useOrderFulfillment,
  useOrderTimeline,
  useReadyToShip,
  useReadyForPickup,
  useStartProcessing,
  useUnassignOrder,
} from "../hooks/useOnlineOrders";
import { OrderStateBadge, OrderStatusBadge } from "../components/OrderStatusBadge";
import { OrderTimeline } from "../components/OrderTimeline";
import { PackagingSection } from "../components/PackagingSection";
import { ShippingSection } from "../components/ShippingSection";
import { FulfillmentLocationPanel } from "../components/FulfillmentLocationPanel";
import { SteadfastReturnDialog } from "../components/SteadfastReturnDialog";
import { CHANNEL_LABELS, type SalesChannel } from "../types/onlineOrders.types";

function DetailRow({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex justify-between gap-4 py-1 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <span className="text-right font-medium text-foreground">{value}</span>
    </div>
  );
}

const COD_METHODS = ["cash", "bangla_qr", "card", "sslcommerz"] as const;

/** Order details & fulfillment (module two §5–§7). Payment and fulfillment
 * badges are always independent — shipping never implies payment. */
export function OnlineOrderDetailsPage() {
  const previous=useLocation();
  const { orderId: orderIdParam } = useParams();
  const orderId = Number(orderIdParam);
  const { hasPermission } = usePermissions();

  const fulfillmentQuery = useOrderFulfillment(orderId);
  const watchCourier = fulfillmentQuery.data?.shipment?.courierBookingState === "booked";
  const orderQuery = useOnlineOrder(orderId, watchCourier);
  const timelineQuery = useOrderTimeline(orderId, watchCourier);

  const confirmOrder = useConfirmOrder();
  const startProcessing = useStartProcessing();
  const cancelOrder = useCancelOrder();
  const readyToShip = useReadyToShip();
  const readyPickup = useReadyForPickup();
  const collectPickup = useConfirmPickup();
  const deliverOrder = useDeliverOrder();
  const markPaid = useMarkOrderPaid();
  const assignOrder = useAssignOrder();
  const unassignOrder = useUnassignOrder();
  const deliveryFailed = useDeliveryFailed();

  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelReason, setCancelReason] = useState("");
  const [collectionKey, setCollectionKey] = useState(() => createRequestUuid());
  const [codOpen, setCodOpen] = useState(false);
  const [codMethod, setCodMethod] = useState<(typeof COD_METHODS)[number]>("cash");
  const [pickedAssignee, setPickedAssignee] = useState<string>("");
  const [scans,setScans]=useState<Record<number,string>>({});
  const [pickupCode, setPickupCode] = useState("");
  const [returnOpen, setReturnOpen] = useState(false);

  const canAssign = hasPermission("orders.assign");
  const staffQuery = useAssignableStaff(canAssign, orderId);

  const order = orderQuery.data;
  const snapshot = fulfillmentQuery.data;

  if (orderQuery.isLoading) {
    return (
      <PageContainer width="narrow">
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-48 rounded-lg" />
        <Skeleton className="h-64 rounded-lg" />
      </PageContainer>
    );
  }

  if (orderQuery.isError || !order) {
    return (
      <PageContainer width="narrow">
        <div
          role="alert"
          className="rounded-lg border border-destructive/30 bg-destructive/10 p-6 text-center"
        >
          <p className="font-medium text-destructive">
            {orderQuery.isError
              ? "Unable to load this order."
              : "Order not found."}
          </p>
          <Button
            render={<Link to={"/online-orders"+previous.search} state={previous.state} />}
            variant="outline"
            size="sm"
            className="mt-3"
          >
            Back to online orders
          </Button>
        </div>
      </PageContainer>
    );
  }

  const tracked=order.items.filter(i=>i.trackingType==="serial");
  const serials=Object.fromEntries(tracked.map(i=>[String(i.id),(scans[i.id]??"").split(/\r?\n/).map(s=>s.trim()).filter(Boolean)]));
  const needsScans=tracked.some(i=>serials[String(i.id)]?.length!==i.quantity||!hasPermission("orders.pack"));
  const status = order.status;
  const fulfillment = order.fulfillmentStatus;
  const isPending = status === "pending";
  const isCompleted = status === "completed";
  const isCancelled = status === "cancelled";
  const unpaid = order.paymentStatus !== "paid" && isCompleted;
  const counterDelivery = order.channel === "pos" || order.channel === "offline";
  const isSteadfastDelivery = fulfillment === "delivered" && snapshot?.shipment?.courierProvider === "steadfast";
  const steadfastReturnReceived = snapshot?.shipment?.courierProvider === "steadfast"
    && snapshot.shipment.courierBookingState === "booked"
    && /^(cancelled|partial_delivered)_return_received$/.test(snapshot.shipment.courierReturnStatus ?? "");
  const hosted=!!order.originStorefrontId;
  const isPickup = Boolean(order.pickupExpiresAt);
  const pickupHoldActive = order.pickupExpiresAt ? new Date(order.pickupExpiresAt).getTime() > Date.now() : false;

  const onAction = async (
    label: string,
    action: () => Promise<void>,
  ): Promise<void> => {
    try {
      await action();
      toast.add({ type: "success", title: label });
    } catch (err) {
      toast.add({
        type: "error",
        title: `Could not ${label.toLowerCase()}`,
        description:
          (isAxiosError<{ message?: string }>(err) && err.response?.data?.message)
          || (err instanceof Error ? err.message : "Unexpected error. Try again."),
      });
    }
  };

  return (
    <PageContainer>
      <Button
        render={<Link to={"/online-orders"+previous.search} state={previous.state} />}
        variant="ghost"
        size="sm"
        className="w-fit"
      >
        <ArrowLeft aria-hidden="true" className="size-4" />
        Orders & Delivery
      </Button>

      {/* Header */}
      <PageHeader
        title={order.invoiceNumber}
        description={
          <>
            {CHANNEL_LABELS[order.channel as SalesChannel] ?? order.channel}
            {order.externalOrderNumber
              ? ` · external #${order.externalOrderNumber}`
              : ""}{" "}
            · {formatDateTime(order.createdAt)}
          </>
        }
        actions={
          <>
            <OrderStateBadge status={status} />
            <OrderStateBadge status={order.paymentStatus} />
            <OrderStatusBadge status={fulfillment} />
          </>
        }
      />

      {!counterDelivery && hasPermission("commission.manage") && canAssign && <OrderCommissionAttribution key={orderId} orderId={orderId} />}
      {!counterDelivery && hasPermission("commission.manage") && hasPermission("payroll.approve") && <OrderCommissionCosts key={`costs-${orderId}`} orderId={orderId} />}
      {!hosted&&order.channel==="custom_storefront"&&hasPermission("sales.return")&&
        <WebsiteExchanges key={order.id} order={order} refresh={()=>{void orderQuery.refetch();void timelineQuery.refetch();void fulfillmentQuery.refetch()}}/>}
      {hosted&&<ServiceUpdates key={orderId} id={orderId}/>}
      {hosted&&!isPickup&&isCompleted&&hasPermission("orders.manage_shipping")&&<ParcelEvidence key={order.id} order={order} failed={snapshot?.shipment?.status==="failed"&&!snapshot.shipment.courierProvider} refresh={()=>{void fulfillmentQuery.refetch();void timelineQuery.refetch()}}/>}
      {tracked.map(i=><div key={i.id} className="rounded-lg border p-4 text-sm">{i.variantName||i.productName} · {i.quantity} serials
      {isPending?hasPermission("orders.pack")?<label className="block">Scan at packing or collection, one serial per line<textarea className="mt-1 block rounded border p-2" value={scans[i.id]??""} onChange={e=>setScans({...scans,[i.id]:e.target.value})}/></label>:<p>Requires packing permission</p>:<p>{i.assignedSerials?.join(", ")}</p>}</div>)}
      {/* Workflow actions */}
      {!isCancelled ? (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card px-4 py-3">
          {hosted && isCompleted && !steadfastReturnReceived && snapshot?.shipment?.courierProvider!=="steadfast" && fulfillment!=="shipped" && hasPermission("sales.return") &&
            <Button variant="outline" onClick={()=>setReturnOpen(true)}>Reverse or return items</Button>}
          {isPending && !isPickup && !order.gatewayExpiresAt && hasPermission("orders.confirm") ? (
            <Button
              type="button"
              disabled={needsScans||confirmOrder.isPending || (!!order.codConfirmBy && new Date(order.codConfirmBy).getTime()<=Date.now())}
              onClick={() =>
                void onAction("Order confirmed", () =>
                  confirmOrder.mutateAsync({orderId,serials}),
                )
              }
            >
              Confirm order
            </Button>
          ) : null}
          {isPickup && isPending && fulfillment === "unfulfilled" && hasPermission("orders.ready_to_ship") ? (
            <Button type="button" disabled={readyPickup.isPending || !pickupHoldActive}
              onClick={() => void onAction("Order ready for pickup", () => readyPickup.mutateAsync(orderId))}>
              Mark ready for pickup
            </Button>
          ) : null}
          {isPickup && isPending && fulfillment === "ready_for_pickup" && hasPermission("orders.deliver") && hasPermission("orders.mark_paid") ? (
            <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
              event.preventDefault();
              if (!pickupHoldActive || collectPickup.isPending) return;
              void onAction("Pickup confirmed", async () => {
                await collectPickup.mutateAsync({ orderId, serials,code: pickupCode.trim() });
                setPickupCode("");
              });
            }}>
              <div className="space-y-1">
                <Label htmlFor="pickup-code">Customer pickup code</Label>
                <Input id="pickup-code" value={pickupCode} onChange={(event) => setPickupCode(event.target.value.toUpperCase())}
                  autoComplete="off" maxLength={12} pattern="[A-Fa-f0-9]{12}" required />
              </div>
              <Button type="submit" disabled={needsScans||collectPickup.isPending || !pickupHoldActive || !/^[A-F0-9]{12}$/.test(pickupCode)}>
                {Number(order.dueAmount) > 0 ? `Confirm pickup and collect ${formatCurrency(Number(order.dueAmount))} cash` : "Confirm pickup"}
              </Button>
            </form>
          ) : null}
          {isPending && order.codConfirmBy && hasPermission("orders.cancel") && <Input value={cancelReason} onChange={e=>setCancelReason(e.target.value)} placeholder="Rejection reason" aria-label="Rejection reason"/>}
          {isPending && hasPermission("orders.cancel") ? (
            <Button
              type="button"
              variant="destructive"
              disabled={!!order.codConfirmBy && !cancelReason.trim()}
              onClick={() => setCancelOpen(true)}
            >
              Cancel order
            </Button>
          ) : null}
          {isCompleted && fulfillment === "confirmed" && hasPermission("orders.process") ? (
            <Button
              type="button"
              disabled={startProcessing.isPending}
              onClick={() =>
                void onAction("Processing started", () =>
                  startProcessing.mutateAsync(orderId),
                )
              }
            >
              <PackageOpen aria-hidden="true" className="size-4" />
              Start processing
            </Button>
          ) : null}
          {isCompleted &&
          ["processing", "packed"].includes(fulfillment) &&
          hasPermission("orders.ready_to_ship") ? (
            <Button
              type="button"
              disabled={readyToShip.isPending || (snapshot?.packages.length ?? 0) === 0}
              title={
                (snapshot?.packages.length ?? 0) === 0
                  ? "Record at least one package first"
                  : undefined
              }
              onClick={() =>
                void onAction("Order is ready to ship", () =>
                  readyToShip.mutateAsync(orderId),
                )
              }
            >
              Mark as ready to ship
            </Button>
          ) : null}
          {isCompleted && fulfillment === "shipped" && !steadfastReturnReceived && hasPermission("orders.deliver") ? (
            <Button
              type="button"
              disabled={deliverOrder.isPending}
              onClick={() =>
                void onAction("Order delivered", () =>
                  deliverOrder.mutateAsync({
                    orderId,
                    payload: unpaid
                      ? { codCollected: false }
                      : {},
                  }),
                )
              }
            >
              <Truck aria-hidden="true" className="size-4" />
              Mark delivered
            </Button>
          ) : null}
          {unpaid && (!hosted || (fulfillment==="delivered" && hasPermission("orders.deliver"))) && (!steadfastReturnReceived || isSteadfastDelivery) && hasPermission("orders.mark_paid") && (!counterDelivery || fulfillment === "shipped" || isSteadfastDelivery)
            && (!isSteadfastDelivery || hasPermission("orders.deliver")) ? (
            <Button
              type="button"
              disabled={markPaid.isPending}
              onClick={() => {
                if (fulfillment === "shipped" || isSteadfastDelivery || hosted) {
                  // COD in transit — collect at delivery with method choice.
                  setCodOpen(true);
                  return;
                }
                void onAction("Payment recorded", () =>
                  markPaid.mutateAsync({ orderId, payload: { method: "cash" } }),
                );
              }}
            >
              {isSteadfastDelivery ? "Record courier COD" : "Record payment collection"}
            </Button>
          ) : null}
          {isCompleted && fulfillment === "shipped" && unpaid && !steadfastReturnReceived && hasPermission("orders.mark_paid") && hasPermission("orders.deliver") ? (
            <Button
              type="button"
              variant="outline"
              onClick={() => setCodOpen(true)}
            >
              Collect COD on delivery
            </Button>
          ) : null}
          {isCompleted &&
          fulfillment === "shipped" &&
          hasPermission("orders.manage_shipping") ? (
            <Button
              type="button"
              variant="outline"
              disabled={deliveryFailed.isPending}
              onClick={() =>
                void onAction("Delivery marked failed", () =>
                  deliveryFailed.mutateAsync({ orderId }),
                )
              }
            >
              <AlertTriangle aria-hidden="true" className="size-4" />
              Mark delivery failed
            </Button>
          ) : null}
        </div>
      ) : (
        <div className="rounded-lg border border-border bg-muted px-4 py-3 text-sm text-muted-foreground">
          This order is cancelled.
        </div>
      )}

      {isPending && order.codConfirmBy && <p role="status">Accept COD by {formatDateTime(order.codConfirmBy)}. Unconfirmed stock will be released.</p>}
      {isPending && order.gatewayExpiresAt && <p role="status">Waiting for gateway verification until {formatDateTime(order.gatewayExpiresAt)}.</p>}
      {hosted && <BranchStock orderId={orderId}/>}
      {/* Assignment (Flexible Operating Model Phase 3) — who owns this order's
       * fulfillment. Visible to everyone; controls require orders.assign. */}
      {(isCompleted || (isPending && order.codConfirmBy)) && !isCancelled && !isPickup ? (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-card px-4 py-3">
          <UserRound aria-hidden="true" className="size-4 text-muted-foreground" />
          <div className="min-w-0">
            <p className="text-sm font-medium text-foreground">
              {order.assignedToName ?? "Unassigned"}
            </p>
            <p className="text-xs text-muted-foreground">
              {order.assignedToName
                ? `Owner of this fulfillment task${order.assignedAt ? ` since ${formatDateTime(order.assignedAt)}` : ""}`
                : "Assign someone so this order has a clear owner."}
            </p>
          </div>
          {canAssign ? (
            <div className="ml-auto flex items-center gap-2">
              <Select
                value={pickedAssignee}
                onValueChange={(value) => setPickedAssignee(value ?? "")}
              >
                <SelectTrigger className="h-9 w-52">
                  <SelectValue placeholder="Change assignee…" />
                </SelectTrigger>
                <SelectContent>
                  {(staffQuery.data ?? []).map((member) => (
                    <SelectItem key={member.id} value={String(member.id)}>
                      {member.fullName}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button
                type="button"
                size="sm"
                disabled={!pickedAssignee || assignOrder.isPending}
                onClick={() => {
                  const userId = Number(pickedAssignee);
                  if (!userId) return;
                  void onAction("Order assigned", async () => {
                    await assignOrder.mutateAsync({ orderId, userId });
                    setPickedAssignee("");
                  });
                }}
              >
                Assign
              </Button>
              {order.assignedToUserId ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={unassignOrder.isPending}
                  onClick={() =>
                    void onAction("Order unassigned", () =>
                      unassignOrder.mutateAsync({ orderId }),
                    )
                  }
                >
                  Remove
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="grid gap-5 lg:grid-cols-3">
        {/* Left column: overview, customer, items */}
        <div className="space-y-5 lg:col-span-2">
          <section className="rounded-lg border border-border bg-card">
            <h2 className="border-b border-border px-4 py-3 text-sm font-semibold text-foreground">
              Order overview
            </h2>
            <div className="grid grid-cols-1 gap-x-8 px-4 py-3 md:grid-cols-2">
              <DetailRow
                label="Channel"
                value={(CHANNEL_LABELS[order.channel as SalesChannel] ?? order.channel) + (order.channel === "custom_storefront" ? order.originStorefrontId ? " #" + order.originStorefrontId : " · Unattributed" : "")}
              />
              <DetailRow
                label="External reference"
                value={order.externalOrderId ?? order.externalOrderNumber ?? "—"}
              />
              <DetailRow label="Order date" value={formatDateTime(order.createdAt)} />
              <DetailRow label="Location" value={order.locationName ?? "—"} />
              {isPickup && <DetailRow label="Fulfillment method" value="Store pickup" />}
              {isPickup && isPending && <DetailRow label={pickupHoldActive ? "Stock held until" : "Stock hold expired"} value={formatDateTime(order.pickupExpiresAt)} />}
              <DetailRow
                label="Assignee"
                value={order.assignedToName ?? <span className="italic text-muted-foreground">Unassigned</span>}
              />
              <DetailRow
                label="Subtotal"
                value={<span className="tabular-nums">{formatCurrency(order.subtotal)}</span>}
              />
              <DetailRow
                label="Discount"
                value={<span className="tabular-nums">{formatCurrency(order.discount)}</span>}
              />
              <DetailRow
                label="VAT"
                value={<span className="tabular-nums">{formatCurrency(order.vat)}</span>}
              />
              <DetailRow
                label="Delivery charge"
                value={<span className="tabular-nums">{formatCurrency(order.deliveryFee)}</span>}
              />
              <DetailRow
                label="Order total"
                value={<span className="tabular-nums">{formatCurrency(order.finalTotal)}</span>}
              />
              <DetailRow
                label="Due"
                value={<span className="tabular-nums">{formatCurrency(order.dueAmount)}</span>}
              />
            </div>
            {order.note ? (
              <p className="border-t border-border px-4 py-2 text-xs text-muted-foreground">
                Note: {order.note}
              </p>
            ) : null}
          </section>

          <section className="rounded-lg border border-border bg-card">
            <h2 className="border-b border-border px-4 py-3 text-sm font-semibold text-foreground">
              Customer &amp; shipping address
            </h2>
            <div className="grid grid-cols-1 gap-x-8 px-4 py-3 md:grid-cols-2">
              <DetailRow label="Customer" value={order.customerName ?? "—"} />
              <DetailRow label="Phone" value={order.customerPhone ?? "—"} />
              <DetailRow label="Email" value={order.customerEmail ?? "—"} />
              <DetailRow
                label="Recipient"
                value={
                  order.shippingName
                    ? `${order.shippingName}${order.shippingPhone ? ` · ${order.shippingPhone}` : ""}`
                    : (order.customerName ?? "—")
                }
              />
              <div className="py-1 text-sm">
                <span className="text-muted-foreground">Shipping address</span>
                <p className="mt-0.5 font-medium text-foreground">
                  {order.shippingAddress
                    ? [
                        order.shippingAddress,
                        order.shippingArea,
                        order.shippingCity,
                      ]
                        .filter(Boolean)
                        .join(", ")
                    : "Per customer record"}
                </p>
              </div>
              <div className="py-1 text-sm">
                <span className="text-muted-foreground">Delivery instructions</span>
                <p className="mt-0.5 font-medium text-foreground">
                  {order.deliveryInstructions ?? "—"}
                </p>
              </div>
            </div>
          </section>

          <section className="overflow-hidden rounded-lg border border-border bg-card">
            <h2 className="border-b border-border px-4 py-3 text-sm font-semibold text-foreground">
              Ordered products
            </h2>
            <Table>
              <TableHeader>
                <TableRow className="bg-muted/50 hover:bg-muted/50">
                  <TableHead className="px-4">Product</TableHead>
                  <TableHead className="px-4">SKU</TableHead>
                  <TableHead className="px-4 text-center">Qty</TableHead>
                  <TableHead className="px-4 text-right">Unit price</TableHead>
                  <TableHead className="px-4 text-right">Line total</TableHead>
                  <TableHead className="px-4 text-center">Stock here</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {order.items.map((item) => {
                  const stock = snapshot?.items.find(
                    (i) => i.saleItemId === item.id,
                  )?.stockAtLocation;
                  return (
                    <TableRow key={item.id}>
                      <TableCell className="px-4 font-medium text-foreground">
                        {item.variantName || item.productName}
                        {item.variantOptions && item.variantName ? (
                          <span className="block text-xs font-normal text-muted-foreground">
                            {item.productName} · {item.variantOptions}
                          </span>
                        ) : null}
                      </TableCell>
                      <TableCell className="px-4 text-muted-foreground">{item.sku}</TableCell>
                      <TableCell className="px-4 text-center tabular-nums">{item.quantity}</TableCell>
                      <TableCell className="px-4 text-right tabular-nums">
                        {formatCurrency(item.sellingPrice)}
                      </TableCell>
                      <TableCell className="px-4 text-right tabular-nums">
                        {formatCurrency(item.lineTotal)}
                      </TableCell>
                      <TableCell className="px-4 text-center tabular-nums">
                        {stock == null ? (
                          <span className="text-muted-foreground">—</span>
                        ) : stock < item.quantity ? (
                          <span className="font-medium text-destructive">{stock}</span>
                        ) : (
                          <span className="text-success">{stock}</span>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </section>

          {isPending && !counterDelivery && !isPickup && order.paymentStatus === "unpaid" && hasPermission("orders.process") &&
            <FulfillmentLocationPanel orderId={orderId} />}
          {!isPickup && <PackagingSection
            orderId={orderId}
            fulfillmentStatus={fulfillment}
            snapshot={snapshot}
            canPack={hasPermission("orders.pack")}
          />}

          {!isPickup && <ShippingSection
            order={order}
            fulfillmentStatus={fulfillment}
            snapshot={snapshot}
            canShip={hasPermission("orders.ship")}
          />}
          {steadfastReturnReceived && isCompleted && (
            <section className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card p-4">
              <div>
                <h2 className="font-semibold">Steadfast return received</h2>
                <p className="text-sm text-muted-foreground">Inspect the parcel and record the items that came back.</p>
              </div>
              {hasPermission("sales.return") && <Button type="button" onClick={() => setReturnOpen(true)}>Inspect return</Button>}
            </section>
          )}
        </div>

        {/* Right column: timeline */}
        <div className="space-y-5">
          <section className="rounded-lg border border-border bg-card">
            <h2 className="border-b border-border px-4 py-3 text-sm font-semibold text-foreground">
              Order timeline
            </h2>
            <div className="px-4 py-4">
              <OrderTimeline
                events={timelineQuery.data}
                isLoading={timelineQuery.isLoading}
              />
            </div>
          </section>
        </div>
      </div>

      {/* Cancel dialog */}
      {returnOpen && <SteadfastReturnDialog hosted={hosted && !steadfastReturnReceived} order={order} onClose={() => setReturnOpen(false)} />}
      <ConfirmDeleteDialog
        open={cancelOpen}
        onOpenChange={setCancelOpen}
        title="Cancel order"
        description="Reserved stock will be released. This cannot be undone."
        entityName="order"
        onConfirm={async () => {
          await onAction("Order cancelled", async () => {
            await cancelOrder.mutateAsync({
              orderId,
              reason: cancelReason || undefined,
            });
          });
          setCancelReason("");
        }}
      />

      {/* COD collection dialog */}
      <Dialog
        open={codOpen}
        onOpenChange={(open) => {
          if (!open) setCodOpen(false);
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{isSteadfastDelivery ? "Record courier COD" : "Collect cash on delivery"}</DialogTitle>
            <DialogDescription>
              Due {formatCurrency(order.dueAmount)}. {isSteadfastDelivery
                ? "Record payment once you’ve received it from the courier."
                : "Choose how the customer paid."}
            </DialogDescription>
          </DialogHeader>
          {codMethod === "cash" && (
            <p className="text-sm text-muted-foreground">
              Record cash only after you receive it. An open drawer at the order branch will include this payment.
            </p>
          )}
          <div className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
            Collection method
            <Select
              value={codMethod}
              onValueChange={(value) =>
                setCodMethod(value as (typeof COD_METHODS)[number])
              }
            >
              <SelectTrigger aria-label="Collection method" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {COD_METHODS.map((m) => (
                  <SelectItem key={m} value={m}>
                    {m}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setCodOpen(false)}
            >
              Cancel
            </Button>
            {!hosted && !isSteadfastDelivery && <Button
              type="button"
              variant="outline"
              disabled={markPaid.isPending || deliverOrder.isPending}
              onClick={async () => {
                setCodOpen(false);
                await onAction("Payment recorded", () =>
                  markPaid.mutateAsync({
                    orderId,
                    payload: { method: codMethod },
                  }),
                );
              }}
            >
              Record payment only
            </Button>}
            <Button
              type="button"
              disabled={markPaid.isPending || deliverOrder.isPending}
              onClick={async () => {
                setCodOpen(false);
                await onAction("COD payment collected", async () => {
                  await deliverOrder.mutateAsync({
                    orderId,
                    payload: {
                      codCollected: true,
                      idempotencyKey: collectionKey,
                      codMethod,
                    },
                  });
                  setCollectionKey(createRequestUuid());
                });
              }}
            >
              {fulfillment==="delivered" ? "Record payment" : "Collect & mark delivered"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </PageContainer>
  );
}

export default OnlineOrderDetailsPage;
import { OrderCommissionAttribution } from "../components/OrderCommissionAttribution";
import { OrderCommissionCosts } from "../components/OrderCommissionCosts";
