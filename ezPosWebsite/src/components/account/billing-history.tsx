"use client";
import { BillingUnavailable } from "./billing-unavailable";
import { useBn } from "../locale";
import { accountText as tr } from "@/lib/account-text";
import { track } from "@/lib/events";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useActiveBusiness } from "@/hooks/useActiveBusiness";
import {
  fetchPublicPlans,
  fetchInvoices,
  fetchPayments,
  initiatePayment,
  checkoutDestination,
  type InvoiceSummary,
  type PaymentSummary,
} from "@/lib/api/portal";

function money(amount: number, currency: string): string {
  return `${currency} ${amount.toLocaleString(undefined, {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  })}`;
}

export function BillingHistory() {
  const bn = useBn();
  const { businessId } = useActiveBusiness();
  const [billingFailed, setBillingFailed] = useState(false);
  const [invoices, setInvoices] = useState<InvoiceSummary[] | null>(null);
  const [payments, setPayments] = useState<PaymentSummary[] | null>(null);
  const [mode, setMode] = useState<"sandbox" | "live" | "disabled">("disabled");
  const online = mode !== "disabled";
  const [payingId, setPayingId] = useState<number | null>(null);
  const [payError, setPayError] = useState<string | null>(null);

  async function payNow(invoiceId: number) {
    const invoice = invoices?.find((i) => i.id === invoiceId);
    if (
      !businessId ||
      payingId !== null ||
      !invoice ||
      invoice.status !== "pending"
    )
      return;
    setPayError(null);
    setPayingId(invoiceId);
    const result = await initiatePayment(businessId, invoiceId);
    const destination =
      result.ok && result.data && mode !== "disabled"
        ? checkoutDestination(invoice, result.data, mode)
        : null;
    if (!destination) {
      setPayingId(null);
      setPayError(
        result.ok
          ? bn
            ? "পেমেন্টের তথ্য ইনভয়েসের সঙ্গে মেলেনি। আবার চেষ্টা করার আগে বিল দেখুন।"
            : "Checkout details could not be confirmed. Review billing before retrying."
          : tr(bn, result.message),
      );
      return;
    }
    // Off to the gateway — the /payment/success page handles verification.
    track("checkout_started");
    window.location.assign(destination);
  }

  useEffect(() => {
    if (!businessId) return;
    void (async () => {
      const [invoiceRes, paymentRes, catalog] = await Promise.all([
        fetchInvoices(businessId),
        fetchPayments(businessId),
        fetchPublicPlans(),
      ]);
      setMode(catalog.data?.find(p => p.onlinePayment)?.checkoutMode ?? "disabled");
      const valid =
        invoiceRes.ok &&
        paymentRes.ok &&
        Array.isArray(invoiceRes.data) &&
        Array.isArray(paymentRes.data);
      setBillingFailed(!valid);
      setInvoices(valid ? invoiceRes.data! : []);
      setPayments(valid ? paymentRes.data! : []);
    })();
  }, [businessId]);

  if (!businessId) {
    return (
      <p className="text-sm text-slate-500">
        {bn ? "এখনও ব্যবসা যোগ করেননি।" : "No business yet."}
      </p>
    );
  }
  if (billingFailed) return <BillingUnavailable />;
  if (invoices === null || payments === null) {
    return (
      <p className="py-12 text-center text-sm text-slate-500" role="status">
        {bn ? "বিলের তথ্য লোড হচ্ছে…" : "Loading billing…"}
      </p>
    );
  }

  return (
    <div className="space-y-8">
      <div>
        {mode === "sandbox" && <p role="status" className="rounded-lg bg-amber-50 p-3 text-amber-950">
          {bn ? "পরীক্ষামূলক পেমেন্ট। আসল টাকা বা কার্ড ব্যবহার করবেন না।" : "SSLCommerz sandbox · Test payments only. Never use real payment details."}
        </p>}
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
          {bn ? "বিল ও পেমেন্ট" : "Billing & payments"}
        </h1>
        <p className="mt-1 text-sm text-slate-500">
          {bn
            ? "প্ল্যান পরিবর্তন ও নবায়নের জন্য ইনভয়েস দেওয়া হয়।"
            : "Invoices are issued for plan changes and renewals."}{" "}
          {online
            ? tr(bn, "For payment help, ")
            : tr(bn, "Live checkout is unavailable. Please ")}{" "}
          <Link href="/account/support" className="jump">
            {bn ? "বিল সংক্রান্ত সহায়তা নিন" : "contact billing support"}
          </Link>
          .
        </p>
      </div>

      {payError ? (
        <p
          className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-2 text-sm text-amber-900"
          role="alert"
        >
          {payError}
        </p>
      ) : null}

      <div className="rounded-2xl border border-slate-200 bg-white shadow-sm">
        <h2 className="border-b border-slate-100 px-6 py-4 text-sm font-semibold text-slate-900">
          {bn ? "ইনভয়েস" : "Invoices"}
        </h2>
        {invoices.length === 0 ? (
          <p className="px-6 py-8 text-sm text-slate-500">
            {bn ? "এখনও ইনভয়েস নেই।" : "No invoices yet."}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="billing-records w-full text-sm">
              <thead className="max-md:sr-only">
                <tr className="text-left text-xs uppercase tracking-wide text-slate-600">
                  <th className="px-6 py-2 font-medium">
                    {bn ? "ইনভয়েস" : "Invoice"}
                  </th>
                  <th className="px-6 py-2 font-medium">
                    {bn ? "মেয়াদ শেষ" : "Period end"}
                  </th>
                  <th className="px-6 py-2 font-medium">
                    {bn ? "পরিমাণ" : "Amount"}
                  </th>
                  <th className="px-6 py-2 font-medium">
                    {bn ? "অবস্থা" : "Status"}
                  </th>
                  <th className="px-6 py-2">
                    <span className="sr-only">{bn ? "বিকল্প" : "Actions"}</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {invoices.map((invoice) => (
                  <tr key={invoice.id}>
                    <td
                      data-title={bn ? "ইনভয়েস" : "Invoice"}
                      className="px-6 py-3 font-medium text-slate-900"
                    >
                      {invoice.invoiceNumber}
                    </td>
                    <td
                      data-title={bn ? "মেয়াদ শেষ" : "Period end"}
                      className="px-6 py-3 text-slate-600"
                    >
                      {invoice.periodEnd
                        ? new Date(invoice.periodEnd).toLocaleDateString(
                            bn ? "bn-BD" : "en-GB",
                          )
                        : "—"}
                    </td>
                    <td
                      data-title={bn ? "পরিমাণ" : "Amount"}
                      className="px-6 py-3 text-slate-600"
                    >
                      {money(invoice.total, invoice.currency)}
                    </td>
                    <td
                      data-title={bn ? "অবস্থা" : "Status"}
                      className="px-6 py-3"
                    >
                      <span
                        className={
                          invoice.status === "paid"
                            ? "font-medium text-green-700"
                            : "font-medium text-amber-700"
                        }
                      >
                        {tr(bn, invoice.status)}
                      </span>
                    </td>
                    <td
                      data-title={bn ? "বিকল্প" : "Actions"}
                      className="px-6 py-3 text-right"
                    >
                      {online && invoice.status === "pending" && payments.some(payment =>
                        payment.invoiceNumber === invoice.invoiceNumber &&
                        ["initiated", "verification_failed"].includes(payment.status)
                      ) ? <span>{bn ? "যাচাইয়ের অপেক্ষায়" : "Awaiting verification"}</span> : online && invoice.status === "pending" ? (
                        <button
                          type="button"
                          className="mr-3 min-h-11 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-60"
                          disabled={payingId !== null}
                          onClick={() => payNow(invoice.id)}
                        >
                          {payingId === invoice.id
                            ? tr(bn, "Opening…")
                            : mode === "sandbox" ? (bn ? "পরীক্ষামূলক পেমেন্ট" : "Test payment") : tr(bn, "Pay now")}
                        </button>
                      ) : null}
                      <Link
                        href={`/account/invoices/${invoice.id}`}
                        className="font-medium text-indigo-700 hover:underline"
                      >
                        {bn ? "দেখুন" : "View"}
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="rounded-2xl border border-slate-200 bg-white shadow-sm">
        <h2 className="border-b border-slate-100 px-6 py-4 text-sm font-semibold text-slate-900">
          {bn ? "পেমেন্ট" : "Payments"}
        </h2>
        {payments.length === 0 ? (
          <p className="px-6 py-8 text-sm text-slate-500">
            {bn ? "এখনও কোনো পেমেন্ট রেকর্ড হয়নি।" : "No payments recorded yet."}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="billing-records w-full text-sm">
              <thead className="max-md:sr-only">
                <tr className="text-left text-xs uppercase tracking-wide text-slate-600">
                  <th className="px-6 py-2 font-medium">
                    {bn ? "তারিখ" : "Date"}
                  </th>
                  <th className="px-6 py-2 font-medium">
                    {bn ? "ইনভয়েস" : "Invoice"}
                  </th>
                  <th className="px-6 py-2 font-medium">
                    {bn ? "পরিমাণ" : "Amount"}
                  </th>
                  <th className="px-6 py-2 font-medium">
                    {bn ? "মাধ্যম" : "Method"}
                  </th>
                  <th className="px-6 py-2 font-medium">
                    {bn ? "অবস্থা" : "Status"}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {payments.map((payment) => (
                  <tr key={payment.id}>
                    <td
                      data-title={bn ? "তারিখ" : "Date"}
                      className="px-6 py-3 text-slate-600"
                    >
                      {payment.paidAt
                        ? new Date(payment.paidAt).toLocaleDateString(
                            bn ? "bn-BD" : "en-GB",
                          )
                        : "—"}
                    </td>
                    <td
                      data-title={bn ? "ইনভয়েস" : "Invoice"}
                      className="px-6 py-3 font-medium text-slate-900"
                    >
                      {payment.invoiceNumber ?? "—"}
                    </td>
                    <td
                      data-title={bn ? "পরিমাণ" : "Amount"}
                      className="px-6 py-3 text-slate-600"
                    >
                      {money(payment.amount, payment.currency)}
                    </td>
                    <td
                      data-title={bn ? "মাধ্যম" : "Method"}
                      className="px-6 py-3 text-slate-600"
                    >
                      {payment.provider ?? "—"}
                    </td>
                    <td
                      data-title={bn ? "অবস্থা" : "Status"}
                      className="px-6 py-3 font-medium text-slate-600"
                    >
                      {tr(bn, payment.status)}
                      {payment.failureReason ? (
                        <span className="block text-xs text-red-600">
                          {payment.failureReason}
                        </span>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
