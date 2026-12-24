"use client";
import { accountText as tr } from "@/lib/account-text";
import { managementText as mt } from "@/lib/management-text";
import { useBn } from "../locale";
import { scheduleLoad } from "@/lib/schedule-load";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  fetchAdminStorefronts,
  fetchAdminStorefront,
  suspendAdminStorefront,
  reactivateAdminStorefront,
  type AdminStorefront,
} from "@/lib/api/saas-admin";

const STATUS_STYLES: Record<string, string> = {
  draft: "bg-slate-100 text-slate-700",
  preview: "bg-amber-100 text-amber-800",
  published: "bg-emerald-100 text-emerald-800",
  suspended: "bg-red-100 text-red-800",
  archived: "bg-slate-200 text-slate-600",
};

/**
 * Platform-wide storefront administration: search, inspect (domains,
 * storage, shoppers), suspend/reactivate. Every mutation is audit-logged
 * backend-side; admins cannot edit tenant content.
 */
export function AdminStorefronts() {
  const bn = useBn();
  const [rows, setRows] = useState<AdminStorefront[] | null>(null);
  const [search, setSearch] = useState("");
  const [message, setMessage] = useState<{
    tone: "info" | "warning";
    text: string;
  } | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);

  const load = useCallback(async (term: string) => {
    const result = await fetchAdminStorefronts(term || undefined);
    if (result.ok && result.data) setRows(result.data);
    else setMessage({ tone: "warning", text: result.message });
  }, []);

  useEffect(() => {
    return scheduleLoad(() => load(""));
  }, [load]);

  async function act(storefrontId: number, action: "suspend" | "reactivate") {
    setBusyId(storefrontId);
    const result =
      action === "suspend"
        ? await suspendAdminStorefront(
            storefrontId,
            "Suspended from SaaS admin",
          )
        : await reactivateAdminStorefront(storefrontId);
    setBusyId(null);
    setMessage({ tone: result.ok ? "info" : "warning", text: result.message });
    await load(search);
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold text-slate-900">
          {bn ? "অনলাইন স্টোর" : "Storefronts"}
        </h1>
        <p className="mt-1 text-sm text-slate-600">
          {bn
            ? "প্ল্যাটফর্মের সব অনলাইন স্টোর। স্থগিত করা ও আবার চালুর তথ্য অডিট লগে থাকে।"
            : "Every hosted storefront on the platform. Suspend/reactivate actions are recorded in the audit log."}
        </p>
      </div>

      {message ? (
        <Alert tone={message.tone} title={message.text} role="status" />
      ) : null}

      <form
        className="flex gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void load(search);
        }}
      >
        <input
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder={
            bn
              ? "স্টোর, সাবডোমেইন বা ব্যবসা দিয়ে খুঁজুন…"
              : "Search by store, subdomain or business…"
          }
          aria-label={bn ? "স্টোর খুঁজুন" : "Search storefronts"}
          className="w-full max-w-sm rounded-lg border border-slate-300 px-3 py-2 text-sm"
        />
        <Button type="submit" variant="outline">
          {bn ? "খুঁজুন" : "Search"}
        </Button>
      </form>

      {rows === null ? (
        <p className="text-sm text-slate-500" role="status">
          {bn ? "লোড হচ্ছে…" : "Loading…"}
        </p>
      ) : rows.length === 0 ? (
        <p className="text-sm text-slate-500">
          {bn ? "কোনো স্টোর পাওয়া যায়নি।" : "No storefronts found."}
        </p>
      ) : (
        <ul className="space-y-2">
          {rows.map((row) => (
            <AdminStorefrontRow
              key={row.id}
              row={row}
              busy={busyId === row.id}
              onAct={act}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function AdminStorefrontRow({
  row,
  busy,
  onAct,
}: {
  row: AdminStorefront;
  busy: boolean;
  onAct: (id: number, action: "suspend" | "reactivate") => Promise<void>;
}) {
  const bn = useBn();
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<
    Awaited<ReturnType<typeof fetchAdminStorefront>>["data"] | null
  >(null);

  async function toggle() {
    if (open) {
      setOpen(false);
      return;
    }
    const result = await fetchAdminStorefront(row.id);
    if (result.ok && result.data) setDetail(result.data);
    setOpen(true);
  }

  return (
    <li className="rounded-xl border border-slate-200 bg-white p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Link
              href="/saas-admin/businesses"
              className="font-semibold text-slate-900 hover:underline"
            >
              {row.name}
            </Link>
            <span
              className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                STATUS_STYLES[row.status] ?? STATUS_STYLES.draft
              }`}
            >
              {tr(bn, row.status)}
            </span>
            {row.businessStatus === "suspended" ? (
              <span className="rounded-full bg-red-50 px-2 py-0.5 text-[11px] font-semibold text-red-700">
                {bn ? "ব্যবসা স্থগিত" : "business suspended"}
              </span>
            ) : null}
          </div>
          <p className="mt-1 truncate text-sm text-slate-500">
            {row.subdomain} · {row.businessName} · {row.domainCount}{" "}
            {bn ? "ডোমেইন" : "domain"}
            {bn || row.domainCount === 1 ? "" : "s"}
            {row.publishedAt
              ? ` · published ${new Date(row.publishedAt).toLocaleDateString()}`
              : ""}
          </p>
        </div>
        <div className="flex gap-2">
          {row.status === "suspended" ? (
            <Button
              size="sm"
              disabled={busy}
              onClick={() => void onAct(row.id, "reactivate")}
            >
              {bn ? "আবার চালু করুন" : "Reactivate"}
            </Button>
          ) : (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void onAct(row.id, "suspend")}
            >
              {bn ? "স্থগিত করুন" : "Suspend"}
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={() => void toggle()}>
            {open ? mt(bn, "Hide") : mt(bn, "Details")}
          </Button>
        </div>
      </div>

      {open && detail ? (
        <div className="mt-3 grid gap-3 border-t border-slate-100 pt-3 text-sm sm:grid-cols-2">
          <div>
            <p className="font-medium text-slate-700">
              {bn ? "ডোমেইন" : "Domains"}
            </p>
            {detail.domains.length === 0 ? (
              <p className="text-slate-500">{bn ? "নেই।" : "None."}</p>
            ) : (
              <ul className="mt-1 space-y-1">
                {detail.domains.map((domain) => (
                  <li key={domain.id}>
                    <span className="font-mono text-xs">{domain.domain}</span>{" "}
                    <span className="text-xs text-slate-500">
                      {tr(bn, domain.status)}
                      {domain.sslStatus === "issued" ? " · SSL" : ""}
                      {domain.lastError ? ` · ${domain.lastError}` : ""}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="space-y-1 text-slate-600">
            <p>
              {bn ? "থিম" : "Theme:"} {detail.themeId}
            </p>
            <p>
              {bn ? "মিডিয়া" : "Media:"} {detail.media.files}{" "}
              {bn ? "টি ফাইল (" : "files ("}
              {(detail.media.bytes / 1024 / 1024).toFixed(1)} MB)
            </p>
            <p>
              {bn ? "ক্রেতার অ্যাকাউন্ট" : "Shopper accounts:"} {detail.shoppers}
            </p>
            <p>
              {bn ? "ট্র্যাকিং" : "Tracking:"}{" "}
              {detail.analyticsEnabled ? "on" : "off"}{" "}
              {bn ? "· অ্যাকাউন্ট" : "· Accounts:"}{" "}
              {detail.shopperAccountsEnabled ? "on" : "off"}
            </p>
          </div>
        </div>
      ) : null}
    </li>
  );
}
