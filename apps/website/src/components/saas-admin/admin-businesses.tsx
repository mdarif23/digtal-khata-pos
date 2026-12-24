"use client";
import { accountText as tr } from "@/lib/account-text";
import { managementText as mt } from "@/lib/management-text";
import { useBn } from "../locale";
import { scheduleLoad } from "@/lib/schedule-load";

import { useCallback, useEffect, useState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { TextField } from "@/components/forms/text-field";
import {
  adminGrantTrial,
  fetchBusinesses,
  setBusinessStatus,
  type AdminBusiness,
} from "@/lib/api/saas-admin";

export function AdminBusinesses() {
  const bn = useBn();
  const [search, setSearch] = useState("");
  const [businesses, setBusinesses] = useState<AdminBusiness[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [message, setMessage] = useState<{ text: string; ok: boolean } | null>(
    null,
  );

  const reload = useCallback(async (term?: string) => {
    const result = await fetchBusinesses(term ? { search: term } : undefined);
    if (result.ok && result.data) {
      setBusinesses(result.data);
      setLoadError(null);
    } else if (result.data === undefined) {
      setLoadError(result.message);
    }
  }, []);

  useEffect(() => {
    return scheduleLoad(() => reload());
  }, [reload]);

  async function toggleStatus(business: AdminBusiness) {
    setBusyId(business.id);
    setMessage(null);
    const target = business.status === "suspended" ? "active" : "suspended";
    let reason: string | undefined;
    if (target === "suspended") {
      reason =
        window.prompt(
          bn
            ? "ব্যবসা স্থগিতের কারণ লিখুন।"
            : "Reason for suspending this business:",
        ) ?? undefined;
      if (reason === undefined) {
        setBusyId(null);
        return;
      }
    }
    const result = await setBusinessStatus(business.id, target, reason);
    setBusyId(null);
    setMessage({ text: result.message, ok: result.ok });
    if (result.ok) await reload(search);
  }

  async function grantTrial(business: AdminBusiness) {
    const raw = window.prompt(
      bn
        ? `${business.name} ব্যবসাকে কত দিনের ফ্রি ট্রায়াল দেবেন? (১–৯০)`
        : `Grant a free trial to "${business.name}" — how many days? (1-90)`,
      "14",
    );
    if (raw === null) return;
    const days = Number(raw);
    if (!Number.isInteger(days) || days < 1 || days > 90) {
      setMessage({
        text: bn
          ? "১ থেকে ৯০ এর মধ্যে পূর্ণসংখ্যা দিন।"
          : "Enter a whole number of days between 1 and 90.",
        ok: false,
      });
      return;
    }
    setBusyId(business.id);
    setMessage(null);
    const result = await adminGrantTrial(business.id, days);
    setBusyId(null);
    setMessage({ text: result.message, ok: result.ok });
    if (result.ok) await reload(search);
  }

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold tracking-tight text-slate-900">
          {bn ? "ব্যবসা" : "Businesses"}
        </h2>
        <p className="mt-1 text-sm text-slate-500">
          {bn
            ? "স্থগিত করলে আবার চালু না করা পর্যন্ত সব সদস্যের প্রবেশ বন্ধ থাকে। প্রতিটি কাজ অডিট লগে থাকে।"
            : "Suspending a business blocks all member access until reactivated — every action is audit-logged."}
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
      {loadError ? (
        <Alert
          tone="warning"
          title={bn ? "ব্যবসার তথ্য পাওয়া যায়নি" : "Could not load businesses"}
        >
          {loadError}
        </Alert>
      ) : null}

      <div className="flex gap-3">
        <TextField
          id="admin-business-search"
          label={bn ? "খুঁজুন" : "Search"}
          hint={
            bn
              ? "ব্যবসার নাম বা মালিকের ইমেইল দিয়ে খুঁজুন।"
              : "By business name or owner email."
          }
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          className="max-w-sm"
        />
        <div className="flex items-end">
          <Button variant="outline" onClick={() => void reload(search)}>
            {bn ? "খুঁজুন" : "Search"}
          </Button>
        </div>
      </div>

      <div className="overflow-x-auto rounded-2xl border border-slate-200 bg-white shadow-sm">
        {businesses === null && !loadError ? (
          <p className="px-6 py-8 text-sm text-slate-500">
            {bn ? "লোড হচ্ছে…" : "Loading…"}
          </p>
        ) : businesses !== null && businesses.length === 0 ? (
          <p className="px-6 py-8 text-sm text-slate-500">
            {bn ? "কোনো ব্যবসা পাওয়া যায়নি।" : "No businesses found."}
          </p>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wide text-slate-400">
                <th className="px-5 py-2 font-medium">
                  {bn ? "ব্যবসা" : "Business"}
                </th>
                <th className="px-5 py-2 font-medium">
                  {bn ? "মালিক" : "Owner"}
                </th>
                <th className="px-5 py-2 font-medium">{bn ? "ধরন" : "Mode"}</th>
                <th className="px-5 py-2 font-medium">
                  {bn ? "প্ল্যান" : "Plan"}
                </th>
                <th className="px-5 py-2 font-medium">
                  {bn ? "ব্যবহারকারী ও শাখা" : "Users / Locations"}
                </th>
                <th className="px-5 py-2 font-medium">
                  {bn ? "অবস্থা" : "Status"}
                </th>
                <th className="px-5 py-2" />
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {(businesses ?? []).map((business) => (
                <tr key={business.id}>
                  <td className="px-5 py-3">
                    <p className="font-medium text-slate-900">
                      {business.name}
                    </p>
                    <p className="text-xs text-slate-400">{business.slug}</p>
                  </td>
                  <td className="px-5 py-3 text-slate-600">
                    {business.ownerName}
                    <span className="block text-xs text-slate-400">
                      {business.ownerEmail}
                    </span>
                  </td>
                  <td className="px-5 py-3 text-slate-600">
                    {business.mode === "physical_only"
                      ? mt(bn, "Physical only")
                      : business.mode === "online_only"
                        ? mt(bn, "Online only")
                        : mt(bn, "Physical + online")}
                    {business.businessType ? (
                      <span className="block text-xs text-slate-400">
                        {business.businessType}
                      </span>
                    ) : null}
                  </td>
                  <td className="px-5 py-3 text-slate-600">
                    {business.planName ?? "—"}
                    <span className="block text-xs text-slate-400">
                      {business.subscriptionStatus ?? "no subscription"}
                    </span>
                  </td>
                  <td className="px-5 py-3 text-slate-600">
                    {business.userCount} / {business.locationCount}
                  </td>
                  <td className="px-5 py-3">
                    <span
                      className={
                        business.status === "suspended"
                          ? "font-medium text-red-600"
                          : "font-medium text-green-700"
                      }
                    >
                      {tr(bn, business.status)}
                    </span>
                  </td>
                  <td className="px-5 py-3 text-right">
                    <div className="flex justify-end gap-1.5">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busyId === business.id}
                        onClick={() => grantTrial(business)}
                      >
                        {bn ? "ট্রায়াল দিন" : "Grant trial"}
                      </Button>
                      <Button
                        size="sm"
                        variant={
                          business.status === "suspended"
                            ? "outline"
                            : "outline"
                        }
                        disabled={busyId === business.id}
                        onClick={() => toggleStatus(business)}
                      >
                        {business.status === "suspended"
                          ? mt(bn, "Reactivate")
                          : mt(bn, "Suspend")}
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
