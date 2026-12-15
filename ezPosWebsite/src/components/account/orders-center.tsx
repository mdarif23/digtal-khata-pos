"use client";
import { accountText as tr } from "@/lib/account-text";
import { managementText as mt } from "@/lib/management-text";
import { useBn } from "../locale";
import { scheduleLoad } from "@/lib/schedule-load";

import { useCallback, useEffect, useRef, useState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useActiveBusiness } from "@/hooks/useActiveBusiness";
import {
  fetchOrderDetail,
  fetchOrders,
  markOrderPaid,
  setFulfillmentStatus,
  type OrderDetail,
  type UnifiedOrder,
} from "@/lib/api/orders";

const CHANNELS = [
  { value: "", label: "All channels" },
  { value: "pos", label: "Physical POS" },
  { value: "woocommerce", label: "WooCommerce" },
  { value: "custom_storefront", label: "Custom storefront" },
] as const;

const STATUSES = ["", "pending", "completed", "cancelled", "refunded"] as const;

const channelLabel: Record<string, string> = {
  pos: "POS",
  offline: "POS (offline)",
  woocommerce: "WooCommerce",
  custom_storefront: "Storefront",
};

function needsFulfillment(order: { channel: string; counterDelivery: boolean }) {
  return order.counterDelivery || order.channel === "woocommerce" || order.channel === "custom_storefront";
}

function money(amount: number | null): string {
  return `BDT ${Number(amount ?? 0).toLocaleString()}`;
}

function detailRow(label: string, value: string) {
  return (
    <div className="flex justify-between py-1 text-sm">
      <span className="text-slate-500">{label}</span>
      <span className="font-medium text-slate-900">{value}</span>
    </div>
  );
}

export function OrdersCenter() {
  const bn = useBn();
  const { businessId } = useActiveBusiness();

  const [channel, setChannel] = useState("");
  const [status, setStatus] = useState("");
  const [orders, setOrders] = useState<UnifiedOrder[] | null>(null);
  const latest = useRef(0);
  const [loadError, setLoadError] = useState(false);
  const [detail, setDetail] = useState<OrderDetail | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; ok: boolean } | null>(
    null,
  );

  const reload = useCallback(
    async (selectId?: number) => {
      if (!businessId) return;
      const sequence = ++latest.current;
      setOrders(null);
      setDetail(null);
      setLoadError(false);
      const result = await fetchOrders(businessId, { channel, status });
      if (sequence !== latest.current) return;
      if (!result.ok || !Array.isArray(result.data?.orders)) {
        setLoadError(true);
        return;
      }
      setOrders(result.data.orders);
      if (selectId) {
        const d = await fetchOrderDetail(businessId, selectId);
        setDetail(d.ok && d.data ? d.data : null);
      }
    },
    [businessId, channel, status],
  );

  useEffect(() => {
    return scheduleLoad(() => reload());
  }, [reload]);

  async function act(
    fn: () => Promise<{ ok: boolean; message: string }>,
    selectId?: number,
  ) {
    setBusy(true);
    setMessage(null);
    const result = await fn();
    setBusy(false);
    setMessage({ text: result.message, ok: result.ok });
    await reload(selectId);
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
          {bn ? "অর্ডার" : "Orders"}
        </h1>
        <p className="mt-1 text-sm text-slate-500">
          {bn
            ? "দোকান ও অনলাইন স্টোরের সব বিক্রি এবং অনলাইন অর্ডারের অগ্রগতি দেখুন।"
            : "Every sale across every channel — the counter and your online stores — with fulfillment tracking for online orders."}
        </p>
      </div>

      {message ? (
        <Alert
          tone={message.ok ? "info" : "warning"}
          title={message.ok ? mt(bn, "Done") : mt(bn, "Action failed")}
        >
          {message.text}
        </Alert>
      ) : null}

      <div className="flex flex-wrap gap-2">
        {CHANNELS.map((c) => (
          <button
            key={c.value || "all"}
            type="button"
            className={
              channel === c.value
                ? "rounded-full bg-indigo-600 px-3 py-1 text-xs font-medium text-white"
                : "rounded-full border border-slate-300 px-3 py-1 text-xs font-medium text-slate-600 hover:border-slate-400"
            }
            onClick={() => setChannel(c.value)}
          >
            {mt(bn, c.label)}
          </button>
        ))}
        <span className="mx-1 text-slate-300">|</span>
        {STATUSES.map((s) => (
          <button
            key={s || "any"}
            type="button"
            className={
              status === s
                ? "rounded-full bg-slate-900 px-3 py-1 text-xs font-medium text-white"
                : "rounded-full border border-slate-300 px-3 py-1 text-xs font-medium text-slate-600 hover:border-slate-400"
            }
            onClick={() => setStatus(s)}
          >
            {tr(bn, s || "any status")}
          </button>
        ))}
      </div>

      <div className="overflow-x-auto rounded-2xl border border-slate-200 bg-white shadow-sm">
        {loadError ? (
          <p role="alert" className="p-5">
            {bn ? "অর্ডার পাওয়া যায়নি। অনুমতি যাচাই করুন।" : "Could not load orders. Check your permissions."}{" "}
            <button className="underline" onClick={() => void reload()}>{bn ? "আবার চেষ্টা করুন" : "Retry"}</button>
          </p>
        ) : orders === null ? (
          <p className="px-5 py-8 text-sm text-slate-500">
            {bn ? "লোড হচ্ছে…" : "Loading…"}
          </p>
        ) : orders.length === 0 ? (
          <p className="px-5 py-8 text-sm text-slate-500">
            {bn ? "এই শর্তে কোনো অর্ডার নেই।" : "No orders match these filters."}
          </p>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wide text-slate-600">
                <th className="px-5 py-2 font-medium">
                  {bn ? "ইনভয়েস" : "Invoice"}
                </th>
                <th className="px-5 py-2 font-medium">
                  {bn ? "মাধ্যম" : "Channel"}
                </th>
                <th className="px-5 py-2 font-medium">
                  {bn ? "ক্রেতা" : "Customer"}
                </th>
                <th className="px-5 py-2 font-medium">
                  {bn ? "মোট" : "Total"}
                </th>
                <th className="px-5 py-2 font-medium">
                  {bn ? "পেমেন্ট" : "Payment"}
                </th>
                <th className="px-5 py-2 font-medium">
                  {bn ? "অর্ডারের অগ্রগতি" : "Fulfillment"}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {orders.map((order) => (
                <tr key={order.id}>
                  <td className="px-5 py-3">
                    <button
                      type="button"
                      className="font-medium text-indigo-700 hover:underline"
                      onClick={() => {
                        setDetail(null);
                        void (async () => {
                          const d = await fetchOrderDetail(
                            businessId!,
                            order.id,
                          );
                          if (d.ok && d.data) setDetail(d.data);
                        })();
                      }}
                    >
                      {order.invoiceNumber}
                    </button>
                    {order.externalOrderNumber ? (
                      <span className="block text-xs text-slate-600">
                        #{order.externalOrderNumber}
                      </span>
                    ) : null}
                  </td>
                  <td className="px-5 py-3 text-slate-600">
                    {tr(bn, channelLabel[order.channel] ?? order.channel)}
                  </td>
                  <td className="px-5 py-3 text-slate-600">
                    {order.customerName ?? "—"}
                  </td>
                  <td className="px-5 py-3 text-slate-600">
                    {money(order.finalTotal)}
                  </td>
                  <td className="px-5 py-3 text-slate-600">
                    {tr(bn, order.paymentStatus)}
                  </td>
                  <td className="px-5 py-3 text-slate-600">
                    {!needsFulfillment(order)
                      ? "—"
                      : tr(bn, order.fulfillmentStatus)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {detail ? (
        <div className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="text-sm font-semibold text-slate-900">
                {detail.invoiceNumber}
                <span className="ml-2 text-xs font-normal text-slate-500">
                  {tr(bn, channelLabel[detail.channel] ?? detail.channel)} ·{" "}
                  {tr(bn, detail.status)} {bn ? "· পেমেন্ট" : "· payment"}{" "}
                  {tr(bn, detail.paymentStatus)}
                </span>
              </p>
              {detail.customerName ? (
                <p className="mt-1 text-xs text-slate-500">
                  {detail.customerName}
                  {detail.customerPhone ? ` · ${detail.customerPhone}` : ""}
                  {detail.customerEmail ? ` · ${detail.customerEmail}` : ""}
                </p>
              ) : null}
            </div>
            {needsFulfillment(detail) && detail.status === "pending" ? (
              <Button
                size="sm"
                disabled={busy}
                onClick={() =>
                  act(() => markOrderPaid(businessId!, detail.id), detail.id)
                }
              >
                {bn ? "পরিশোধিত চিহ্নিত করুন (COD)" : "Mark paid (COD)"}
              </Button>
            ) : null}
            {needsFulfillment(detail) && detail.status === "completed" ? (
              <div className="flex gap-2">
                {(["processing", "shipped", "delivered"] as const)
                  .filter(
                    (s) =>
                      !(
                        (detail.fulfillmentStatus === "processing" &&
                          s === "processing") ||
                        (detail.fulfillmentStatus === "shipped" &&
                          s === "shipped") ||
                        (detail.fulfillmentStatus === "delivered" &&
                          s === "delivered")
                      ),
                  )
                  .map((s) => (
                    <Button
                      key={s}
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() =>
                        act(
                          () => setFulfillmentStatus(businessId!, detail.id, s),
                          detail.id,
                        )
                      }
                    >
                      {bn ? "চিহ্নিত করুন" : "Mark"} {tr(bn, s)}
                    </Button>
                  ))}
              </div>
            ) : null}
          </div>

          <div className="mt-4 grid gap-6 lg:grid-cols-2">
            <div>
              <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-600">
                {bn ? "পণ্য" : "Items"}
              </h3>
              <ul className="mt-2 divide-y divide-slate-100">
                {detail.items.map((item) => (
                  <li
                    key={item.id}
                    className="flex justify-between py-2 text-sm"
                  >
                    <span className="text-slate-700">
                      {item.productName}
                      <span className="block text-xs text-slate-600">
                        {item.sku} · ×{item.quantity}
                      </span>
                    </span>
                    <span className="font-medium text-slate-900">
                      {money(item.lineTotal)}
                    </span>
                  </li>
                ))}
              </ul>
              <div className="mt-3 border-t border-slate-100 pt-2">
                {detailRow(tr(bn, "Subtotal"), money(detail.subtotal))}
                {detail.vat
                  ? detailRow(tr(bn, "VAT"), money(detail.vat))
                  : null}
                {detailRow(tr(bn, "Total"), money(detail.finalTotal))}
                {detail.dueAmount && detail.dueAmount > 0
                  ? detailRow(tr(bn, "Due"), money(detail.dueAmount))
                  : null}
              </div>
            </div>
            <div className="text-sm text-slate-600">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-600">
                {bn ? "বিস্তারিত" : "Details"}
              </h3>
              <div className="mt-2 space-y-1">
                {detailRow(tr(bn, "Location"), detail.locationName ?? "—")}
                {detailRow(
                  tr(bn, "Placed"),
                  detail.createdAt
                    ? new Date(detail.createdAt).toLocaleString(bn ? "bn-BD" : "en-GB", { timeZone: "Asia/Dhaka" })
                    : "—",
                )}
                {detail.externalOrderNumber
                  ? detailRow(
                      tr(bn, "External ref"),
                      detail.externalOrderNumber,
                    )
                  : null}
                {detail.note ? detailRow(tr(bn, "Note"), detail.note) : null}
                {detailRow(
                  tr(bn, "Fulfillment"),
                  !needsFulfillment(detail) ? "—" : tr(bn, detail.fulfillmentStatus),
                )}
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
