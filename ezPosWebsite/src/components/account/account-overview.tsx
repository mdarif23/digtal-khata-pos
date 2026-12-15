"use client";
import { BillingUnavailable } from "./billing-unavailable";
import { useBn } from "../locale";
import { accountText as tr } from "@/lib/account-text";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useActiveBusiness } from "@/hooks/useActiveBusiness";
import { fetchSubscription } from "@/lib/api/account";
import {
  fetchInvoices,
  fetchPayments,
  type InvoiceSummary,
  type PaymentSummary,
} from "@/lib/api/portal";

function statusLabel(status: string, trial: boolean): string {
  if (trial && status === "trialing") return "Free trial";
  if (trial && status === "expired") return "Trial ended";
  if (status === "active") return "Active";
  if (status === "past_due") return "Payment due";
  if (status === "suspended") return "Suspended";
  if (status === "canceled" || status === "expired") return "Ended — read-only";
  return "No plan yet — read-only";
}

function daysLeft(endIso: string | null): number | null {
  if (!endIso) return null;
  const ms = new Date(endIso).getTime() - Date.now();
  return Math.max(0, Math.ceil(ms / (24 * 60 * 60 * 1000)));
}

function money(amount: number, currency: string): string {
  return `${currency} ${amount.toLocaleString(undefined, {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  })}`;
}

function UsageRow({
  label,
  used,
  max,
}: {
  label: string;
  used: number;
  max: number | null | undefined;
}) {
  const unspecified = max === null || max === undefined;
  const pct = unspecified ? 0 : Math.min(100, Math.round((used / max) * 100));
  return (
    <div>
      <div className="flex items-baseline justify-between text-sm">
        <span className="font-medium text-slate-700">{label}</span>
        <span className="text-slate-500">
          {used} / {unspecified ? "unspecified" : max}
        </span>
      </div>
      {!unspecified ? (
        <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
          <div
            className={
              pct >= 100
                ? "h-full rounded-full bg-red-500"
                : "h-full rounded-full bg-indigo-600"
            }
            style={{ width: `${pct}%` }}
          />
        </div>
      ) : null}
    </div>
  );
}

export function AccountOverview() {
  const bn = useBn();
  const { businessId, business: membership } = useActiveBusiness();
  const [sub, setSub] = useState<Awaited<
    ReturnType<typeof fetchSubscription>
  > | null>(null);
  const [billingFailed, setBillingFailed] = useState(false);
  const [invoices, setInvoices] = useState<InvoiceSummary[]>([]);
  const [payments, setPayments] = useState<PaymentSummary[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!businessId) {
      return;
    }
    void (async () => {
      const [subRes, invoiceRes, paymentRes] = await Promise.all([
        fetchSubscription(businessId),
        fetchInvoices(businessId),
        fetchPayments(businessId),
      ]);
      setSub(subRes.ok ? subRes : null);
      const valid =
        invoiceRes.ok &&
        paymentRes.ok &&
        Array.isArray(invoiceRes.data) &&
        Array.isArray(paymentRes.data);
      setBillingFailed(!valid);
      setInvoices(valid ? invoiceRes.data! : []);
      setPayments(valid ? paymentRes.data! : []);
      setLoading(false);
    })();
  }, [businessId]);

  if (!businessId) {
    return (
      <div className="rounded-2xl border border-dashed border-slate-300 p-8 text-center text-sm text-slate-500">
        {bn
          ? "এখনও ব্যবসা যোগ করেননি।"
          : "No business yet — create one from the"}{" "}
        <Link
          href="/dashboard"
          className="font-medium text-indigo-700 hover:underline"
        >
          {bn ? "ড্যাশবোর্ড" : "dashboard"}
        </Link>{" "}
        {bn ? "থেকে যোগ করুন।" : "first."}
      </div>
    );
  }

  if (!loading && !sub)
    return (
      <p role="alert">
        {bn ? "অ্যাকাউন্টের তথ্য পাওয়া যায়নি।" : "Account unavailable."}{" "}
        <button onClick={() => location.reload()}>
          {bn ? "আবার চেষ্টা করুন" : "Retry"}
        </button>
      </p>
    );
  if (loading || !sub) {
    return (
      <p className="py-12 text-center text-sm text-slate-500" role="status">
        {bn ? "অ্যাকাউন্ট লোড হচ্ছে…" : tr(bn, "Loading your account…")}
      </p>
    );
  }

  const { subscription, plan, usage } = sub.data ?? {};
  const remaining = daysLeft(subscription?.currentPeriodEnd ?? null);

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
            {membership?.businessName}
          </h1>
          <p className="mt-1 text-sm text-slate-500">
            {bn
              ? "সাবস্ক্রিপশন ও ব্যবহারের সারাংশ।"
              : "Subscription and usage at a glance."}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Link
            href="/account/business-operations"
            className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 shadow-sm hover:border-slate-400"
          >
            {bn ? "ব্যবসা পরিচালনা" : "Business Operations"}
          </Link>
          <Link
            href="/account/subscription"
            className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white shadow-sm hover:bg-indigo-700"
          >
            {bn ? "সাবস্ক্রিপশন পরিচালনা" : "Manage subscription"}
          </Link>
        </div>
      </div>

      <div className="panel">
        <h2 className="font-semibold">{bn ? "শুরু করুন" : "Getting started"}</h2>
        <ul className="mt-3 space-y-2">
          <li>{bn ? "✓ ব্যবসা তৈরি হয়েছে" : "✓ Business created"}</li>
          <li>
            {usage?.locations ? "✓ " : ""}
            <Link className="jump" href={"/onboarding?business=" + businessId}>
              {bn ? "ব্যবসা ও শাখা যাচাই করুন" : "Review business and location"}
            </Link>
          </li>
          <li>
            {usage?.products ? "✓ " : ""}
            <Link className="jump" href="/migration">
              {bn ? "পণ্য যোগ করুন" : "Add products"}
            </Link>
          </li>
          <li>
            <Link className="jump" href="/getting-started">
              {bn
                ? "প্রারম্ভিক স্টক, রসিদ ও প্রথম বিক্রয় যাচাই করুন →"
                : "Check opening stock, receipts and first sale →"}
            </Link>
          </li>
        </ul>
      </div>
      <div className="grid gap-6 sm:grid-cols-2">
        <div className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
          <h2 className="text-sm font-semibold text-slate-900">
            {bn ? "বর্তমান প্ল্যান" : "Current plan"}
          </h2>
          <p className="mt-2 text-2xl font-semibold tracking-tight text-slate-900">
            {plan?.name ?? tr(bn, "No plan")}
          </p>
          <p className="mt-1 text-sm">
            <span
              className={
                subscription?.accessMode === "full"
                  ? "font-medium text-green-700"
                  : "font-medium text-amber-700"
              }
            >
              {tr(
                bn,
                statusLabel(
                  subscription?.status ?? "none",
                  subscription?.trial ?? false,
                ),
              )}
            </span>
            {subscription?.trial &&
            remaining !== null &&
            subscription.status === "trialing"
              ? bn
                ? ` · আরও ${remaining} দিন বাকি`
                : ` · ${remaining} day${remaining === 1 ? "" : "s"} left`
              : ""}
          </p>
          {subscription?.currentPeriodEnd ? (
            <p className="mt-1 text-xs text-slate-500">
              {subscription.status === "trialing"
                ? tr(bn, "Trial ends")
                : tr(bn, "Next billing date")}
              :{" "}
              {new Date(subscription.currentPeriodEnd).toLocaleDateString(
                bn ? "bn-BD" : "en-GB",
              )}
            </p>
          ) : null}
          {subscription?.accessMode === "read_only" ? (
            <p className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900">
              {bn
                ? "এখন শুধু দেখতে পারবেন। পরিবর্তন করতে একটি প্ল্যান বেছে নিন।"
                : "Read-only mode — choose a plan to keep making changes."}
            </p>
          ) : null}
        </div>

        <div className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
          <h2 className="text-sm font-semibold text-slate-900">
            {bn ? "ব্যবহার" : "Usage"}
          </h2>
          <div className="mt-4 space-y-4">
            <UsageRow
              label={tr(bn, "Team members")}
              used={usage?.users ?? 0}
              max={plan?.limits?.maxUsers}
            />
            <UsageRow
              label={tr(bn, "Locations")}
              used={usage?.locations ?? 0}
              max={plan?.limits?.maxLocations}
            />
            <UsageRow
              label={tr(bn, "Active products")}
              used={usage?.products ?? 0}
              max={plan?.limits?.maxProducts}
            />
          </div>
        </div>
      </div>

      {billingFailed ? (
        <BillingUnavailable />
      ) : (
        <div className="grid gap-6 lg:grid-cols-2">
          <div className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-900">
                {bn ? "সাম্প্রতিক ইনভয়েস" : "Recent invoices"}
              </h2>
              <Link
                href="/account/billing"
                className="text-xs font-medium text-indigo-700 hover:underline"
              >
                {bn ? "সব দেখুন" : "View all"}
              </Link>
            </div>
            {invoices.length === 0 ? (
              <p className="mt-4 text-sm text-slate-500">
                {bn ? "এখনও ইনভয়েস নেই।" : "No invoices yet."}
              </p>
            ) : (
              <ul className="mt-4 divide-y divide-slate-100">
                {invoices.slice(0, 4).map((invoice) => (
                  <li
                    key={invoice.id}
                    className="flex flex-wrap gap-2 items-center justify-between py-2.5 text-sm [overflow-wrap:anywhere]"
                  >
                    <Link
                      href={`/account/invoices/${invoice.id}`}
                      className="font-medium text-indigo-700 hover:underline"
                    >
                      {invoice.invoiceNumber}
                    </Link>
                    <span className="text-slate-500">
                      {money(invoice.total, invoice.currency)}
                    </span>
                    <span
                      className={
                        invoice.status === "paid"
                          ? "font-medium text-green-700"
                          : "font-medium text-amber-700"
                      }
                    >
                      {tr(bn, invoice.status)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-900">
                {bn ? "সাম্প্রতিক পেমেন্ট" : "Recent payments"}
              </h2>
              <Link
                href="/account/billing"
                className="text-xs font-medium text-indigo-700 hover:underline"
              >
                {bn ? "সব দেখুন" : "View all"}
              </Link>
            </div>
            {payments.length === 0 ? (
              <p className="mt-4 text-sm text-slate-500">
                {bn
                  ? "এখনও কোনো পেমেন্ট রেকর্ড হয়নি।"
                  : "No payments recorded yet."}
              </p>
            ) : (
              <ul className="mt-4 divide-y divide-slate-100">
                {payments.slice(0, 4).map((payment) => (
                  <li
                    key={payment.id}
                    className="flex flex-wrap gap-2 items-center justify-between py-2.5 text-sm [overflow-wrap:anywhere]"
                  >
                    <span className="font-medium text-slate-700">
                      {payment.invoiceNumber ?? "—"}
                    </span>
                    <span className="text-slate-500">
                      {money(payment.amount, payment.currency)}
                    </span>
                    <span className="font-medium text-slate-600">
                      {tr(bn, payment.status)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
