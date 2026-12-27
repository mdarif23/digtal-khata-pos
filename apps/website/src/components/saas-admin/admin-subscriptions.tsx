"use client";
import { accountText as tr } from "@/lib/account-text";
import { managementText as mt } from "@/lib/management-text";
import { useBn } from "../locale";
import { scheduleLoad } from "@/lib/schedule-load";

import { useCallback, useEffect, useState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  fetchAllPlans,
  fetchSubscriptions,
  adminChangePlan,
  adminExtend,
  adminSubscriptionAction,
  type AdminSubscription,
} from "@/lib/api/saas-admin";

const STATUS_FILTERS = [
  "",
  "active",
  "trialing",
  "past_due",
  "suspended",
  "canceled",
  "expired",
] as const;

export function AdminSubscriptions() {
  const bn = useBn();
  const [statusFilter, setStatusFilter] = useState<string>("");
  const [subs, setSubs] = useState<AdminSubscription[] | null>(null);
  const [plans, setPlans] = useState<{ id: number; name: string }[]>([]);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [message, setMessage] = useState<{ text: string; ok: boolean } | null>(
    null,
  );
  const [loadError, setLoadError] = useState<string | null>(null);

  const reload = useCallback(async (status: string) => {
    const result = await fetchSubscriptions(status ? { status } : undefined);
    if (result.ok && result.data) {
      setSubs(result.data);
      setLoadError(null);
    } else if (result.data === undefined) {
      setLoadError(result.message);
    }
  }, []);

  useEffect(() => {
    return scheduleLoad(() => reload(statusFilter));
  }, [reload, statusFilter]);

  useEffect(() => {
    void (async () => {
      const result = await fetchAllPlans();
      if (result.ok && result.data) {
        setPlans(
          result.data
            .filter((p) => p.isActive)
            .map((p) => ({ id: p.id, name: p.name })),
        );
      }
    })();
  }, []);

  async function run(
    id: number,
    action: () => Promise<{ ok: boolean; message: string }>,
  ) {
    setBusyId(id);
    setMessage(null);
    const result = await action();
    setBusyId(null);
    setMessage({ text: result.message, ok: result.ok });
    if (result.ok) await reload(statusFilter);
  }

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold tracking-tight text-slate-900">
          {bn ? "সাবস্ক্রিপশন" : "Subscriptions"}
        </h2>
        <p className="mt-1 text-sm text-slate-500">
          {bn
            ? "আপনার পরিবর্তনগুলো প্রশাসক অ্যাকাউন্টের নামে অডিট লগ ও সাবস্ক্রিপশনের ইতিহাসে থাকবে।"
            : "Manual changes are attributed to your admin account in the audit trail and subscription events."}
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
          title={bn ? "সাবস্ক্রিপশন পাওয়া যায়নি" : "Could not load subscriptions"}
        >
          {loadError}
        </Alert>
      ) : null}

      <div className="flex flex-wrap gap-2">
        {STATUS_FILTERS.map((status) => (
          <button
            key={status || "all"}
            type="button"
            className={
              statusFilter === status
                ? "rounded-full bg-indigo-600 px-3 py-1 text-xs font-medium text-white"
                : "rounded-full border border-slate-300 px-3 py-1 text-xs font-medium text-slate-600 hover:border-slate-400"
            }
            onClick={() => setStatusFilter(status)}
          >
            {status || "all"}
          </button>
        ))}
      </div>

      <div className="overflow-x-auto rounded-2xl border border-slate-200 bg-white shadow-sm">
        {subs === null && !loadError ? (
          <p className="px-6 py-8 text-sm text-slate-500">
            {bn ? "লোড হচ্ছে…" : "Loading…"}
          </p>
        ) : subs !== null && subs.length === 0 ? (
          <p className="px-6 py-8 text-sm text-slate-500">
            {bn ? "কোনো সাবস্ক্রিপশন পাওয়া যায়নি।" : "No subscriptions found."}
          </p>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wide text-slate-400">
                <th className="px-5 py-2 font-medium">
                  {bn ? "ব্যবসা" : "Business"}
                </th>
                <th className="px-5 py-2 font-medium">
                  {bn ? "প্ল্যান" : "Plan"}
                </th>
                <th className="px-5 py-2 font-medium">
                  {bn ? "অবস্থা" : "Status"}
                </th>
                <th className="px-5 py-2 font-medium">
                  {bn ? "মেয়াদ শেষ" : "Period ends"}
                </th>
                <th className="px-5 py-2">{bn ? "বিকল্প" : "Actions"}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {(subs ?? []).map((sub) => (
                <tr key={sub.id}>
                  <td className="px-5 py-3 font-medium text-slate-900">
                    {sub.businessName}
                  </td>
                  <td className="px-5 py-3 text-slate-600">
                    {sub.planName}
                    <span className="block text-xs text-slate-400">
                      {sub.planInterval} · {sub.planPrice}
                    </span>
                  </td>
                  <td className="px-5 py-3">
                    <span className="font-medium text-slate-700">
                      {tr(bn, sub.status)}
                    </span>
                    {sub.cancelAtPeriodEnd ? (
                      <span className="block text-xs text-amber-600">
                        {bn ? "মেয়াদ শেষে বাতিল" : "cancels at period end"}
                      </span>
                    ) : null}
                  </td>
                  <td className="px-5 py-3 text-slate-600">
                    {new Date(sub.currentPeriodEnd).toLocaleDateString()}
                  </td>
                  <td className="px-5 py-3">
                    {sub.superseded ? (
                      <span className="text-xs text-slate-500">
                        {bn ? "পুরনো সাবস্ক্রিপশন" : "Previous subscription"}
                      </span>
                    ) : (
                    <div className="flex flex-wrap gap-1.5">
                      <select
                        aria-label={`Change plan for ${sub.businessName}`}
                        className="rounded-lg border border-slate-300 px-2 py-1 text-xs"
                        defaultValue=""
                        disabled={busyId === sub.id}
                        onChange={(event) => {
                          const planId = Number(event.target.value);
                          if (planId > 0) {
                            void run(sub.id, () =>
                              adminChangePlan(sub.id, planId),
                            );
                            event.target.value = "";
                          }
                        }}
                      >
                        <option value="">
                          {bn ? "প্ল্যান বদলান…" : "Change plan…"}
                        </option>
                        {plans.map((plan) => (
                          <option key={plan.id} value={plan.id}>
                            {plan.name}
                          </option>
                        ))}
                      </select>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busyId === sub.id || sub.status === "expired" || sub.status === "canceled"}
                        onClick={() => void run(sub.id, () => adminExtend(sub.id, 7))}
                      >
                        {bn ? "+৭ দিন" : "+7d"}
                      </Button>
                      {sub.status === "expired" && (
                        <span className="text-xs text-amber-800">
                          {bn ? "মেয়াদ শেষ। নবায়ন বা ট্রায়াল প্রয়োজন।" : "Expired. Renew or grant a trial to restore access."}
                        </span>
                      )}
                      {sub.status === "suspended" ? (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busyId === sub.id}
                          onClick={() =>
                            void run(sub.id, () =>
                              adminSubscriptionAction(sub.id, "reactivate"),
                            )
                          }
                        >
                          {bn ? "আবার চালু করুন" : "Reactivate"}
                        </Button>
                      ) : (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={
                            busyId === sub.id ||
                            !["active", "trialing", "past_due"].includes(
                              sub.status,
                            )
                          }
                          onClick={() =>
                            void run(sub.id, () =>
                              adminSubscriptionAction(sub.id, "suspend"),
                            )
                          }
                        >
                          {bn ? "স্থগিত করুন" : "Suspend"}
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={
                          busyId === sub.id || !["active", "trialing", "past_due"].includes(sub.status)
                        }
                        onClick={() =>
                          void run(sub.id, () =>
                            adminSubscriptionAction(sub.id, "cancel"),
                          )
                        }
                      >
                        {bn ? "বাতিল" : "Cancel"}
                      </Button>
                    </div>
                    )}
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
