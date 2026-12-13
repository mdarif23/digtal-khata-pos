"use client";
import { accountText } from "@/lib/account-text";
import { useBn } from "../locale";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useActiveBusiness } from "@/hooks/useActiveBusiness";
import { fetchInvoice, type InvoiceDetail } from "@/lib/api/portal";

function money(amount: number, currency: string): string {
  return `${currency} ${amount.toLocaleString(undefined, {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  })}`;
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between py-1.5 text-sm">
      <span className="text-slate-500">{label}</span>
      <span className="font-medium text-slate-900">{value}</span>
    </div>
  );
}

export function InvoiceView() {
  const bn = useBn();
  const params = useParams<{ id: string }>();
  const { businessId, business } = useActiveBusiness();
  const [invoice, setInvoice] = useState<InvoiceDetail | null>(null);
  const [notFound, setNotFound] = useState(false);

  useEffect(() => {
    if (!businessId || !params?.id) return;
    void (async () => {
      const result = await fetchInvoice(businessId, Number(params.id));
      if (result.ok && result.data) setInvoice(result.data);
      else setNotFound(true);
    })();
  }, [businessId, params?.id]);

  if (notFound) {
    return (
      <p className="text-sm text-slate-500">
        {bn ? "ইনভয়েস পাওয়া যায়নি।" : "Invoice not found."}{" "}
        <Link
          href="/account/billing"
          className="text-indigo-700 hover:underline"
        >
          {bn ? "বিলে ফিরুন" : "Back to billing"}
        </Link>
      </p>
    );
  }
  if (!invoice) {
    return (
      <p className="py-12 text-center text-sm text-slate-500" role="status">
        {bn ? "ইনভয়েস লোড হচ্ছে…" : "Loading invoice…"}
      </p>
    );
  }

  return (
    <div>
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3 print:hidden">
        <Link
          href="/account/billing"
          className="text-sm font-medium text-indigo-700 hover:underline"
        >
          {bn ? "← বিলে ফিরুন" : "← Back to billing"}
        </Link>
        <button
          type="button"
          onClick={() => window.print()}
          className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white shadow-sm hover:bg-indigo-700"
        >
          {bn ? "প্রিন্ট বা PDF হিসেবে সংরক্ষণ করুন" : "Print / save as PDF"}
        </button>
      </div>

      <div className="mx-auto max-w-2xl rounded-2xl border border-slate-200 bg-white p-8 shadow-sm print:border-0 print:shadow-none">
        <div className="flex items-start justify-between">
          <div>
            <p className="text-lg font-bold text-indigo-700">ezPos</p>
            <p className="text-xs text-slate-500">
              {bn
                ? "খুচরা বিক্রির জন্য ওয়েবভিত্তিক POS"
                : "Web-based point of sale for retail"}
            </p>
          </div>
          <div className="text-right">
            <p className="text-sm font-semibold text-slate-900">
              {bn ? "ইনভয়েস" : "INVOICE"}
            </p>
            <p className="text-sm text-slate-600">{invoice.invoiceNumber}</p>
            <p
              className={
                invoice.status === "paid"
                  ? "mt-1 text-xs font-semibold text-green-700"
                  : "mt-1 text-xs font-semibold text-amber-700"
              }
            >
              {bn
                ? accountText(bn, invoice.status)
                : invoice.status.toUpperCase()}
            </p>
          </div>
        </div>

        <div className="mt-8 grid gap-6 sm:grid-cols-2">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wide text-slate-400">
              {bn ? "বিল প্রাপক" : "Billed to"}
            </p>
            <p className="mt-1 text-sm font-medium text-slate-900">
              {business?.businessName}
            </p>
          </div>
          <div className="sm:text-right">
            <p className="text-xs font-semibold uppercase tracking-wide text-slate-400">
              {bn ? "ইস্যুর তারিখ" : "Issued"}
            </p>
            <p className="mt-1 text-sm text-slate-900">
              {new Date(invoice.issuedAt).toLocaleDateString(
                bn ? "bn-BD" : "en-GB",
              )}
            </p>
            {invoice.dueAt ? (
              <>
                <p className="mt-2 text-xs font-semibold uppercase tracking-wide text-slate-400">
                  {bn ? "পরিশোধের সময়সীমা" : "Due"}
                </p>
                <p className="mt-1 text-sm text-slate-900">
                  {new Date(invoice.dueAt).toLocaleDateString(
                    bn ? "bn-BD" : "en-GB",
                  )}
                </p>
              </>
            ) : null}
          </div>
        </div>

        <table className="mt-8 w-full text-sm">
          <thead>
            <tr className="border-b border-slate-200 text-left text-xs uppercase tracking-wide text-slate-400">
              <th className="py-2 font-medium">
                {bn ? "বিবরণ" : "Description"}
              </th>
              <th className="py-2 text-right font-medium">
                {bn ? "পরিমাণ" : "Amount"}
              </th>
            </tr>
          </thead>
          <tbody>
            <tr className="border-b border-slate-100">
              <td className="py-3 text-slate-900">
                {invoice.planName ?? (bn ? "সাবস্ক্রিপশন" : "Subscription")}
                {invoice.periodStart && invoice.periodEnd ? (
                  <span className="block text-xs text-slate-500">
                    {new Date(invoice.periodStart).toLocaleDateString(
                      bn ? "bn-BD" : "en-GB",
                    )}{" "}
                    –{" "}
                    {new Date(invoice.periodEnd).toLocaleDateString(
                      bn ? "bn-BD" : "en-GB",
                    )}
                  </span>
                ) : null}
              </td>
              <td className="py-3 text-right font-medium text-slate-900">
                {money(invoice.subtotal, invoice.currency)}
              </td>
            </tr>
          </tbody>
        </table>

        <div className="mt-4 ml-auto max-w-xs">
          <Row
            label={bn ? "উপমোট" : "Subtotal"}
            value={money(invoice.subtotal, invoice.currency)}
          />
          {invoice.discount > 0 ? (
            <Row
              label={bn ? "ছাড়" : "Discount"}
              value={`−${money(invoice.discount, invoice.currency)}`}
            />
          ) : null}
          {invoice.vatAmount > 0 ? (
            <Row
              label={bn ? "ভ্যাট" : "VAT"}
              value={money(invoice.vatAmount, invoice.currency)}
            />
          ) : null}
          <Row
            label={bn ? "মোট" : "Total"}
            value={money(invoice.total, invoice.currency)}
          />
          {invoice.paidAt ? (
            <p className="mt-2 text-right text-xs text-green-700">
              {bn ? "পরিশোধিত" : "Paid"}{" "}
              {new Date(invoice.paidAt).toLocaleDateString(
                bn ? "bn-BD" : "en-GB",
              )}
            </p>
          ) : null}
        </div>

        <p className="mt-10 border-t border-slate-100 pt-4 text-xs text-slate-400">
          {bn
            ? "ইনভয়েসটি ezPos তৈরি করেছে। প্রশ্ন থাকলে অ্যাকাউন্ট থেকে আমাদের সঙ্গে যোগাযোগ করুন।"
            : "This invoice was generated by ezPos. Questions? Contact us through your account portal."}
        </p>
      </div>
    </div>
  );
}
