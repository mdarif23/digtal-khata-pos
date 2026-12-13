"use client";
import { accountText as tr } from "@/lib/account-text";
import { managementText as mt } from "@/lib/management-text";
import { useBn } from "../locale";
import { scheduleLoad } from "@/lib/schedule-load";

import { useCallback, useEffect, useState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { TextField } from "@/components/forms/text-field";
import { useActiveBusiness } from "@/hooks/useActiveBusiness";
import {
  connectWoocommerce,
  createStorefrontKey,
  disconnectIntegration,
  fetchIntegrations,
  fetchStorefrontKeys,
  fetchSyncLogs,
  revokeStorefrontKey,
  syncProducts,
  syncStock,
  type Integration,
  type StorefrontKey,
  type SyncLog,
} from "@/lib/api/integrations";
import {
  fetchBusiness,
  updateBusinessMode,
  type BusinessMode,
} from "@/lib/api/account";

const statusStyle: Record<string, string> = {
  connected: "font-medium text-green-700",
  error: "font-medium text-red-600",
  paused: "font-medium text-amber-700",
  disconnected: "font-medium text-slate-400",
};

export function IntegrationsCenter() {
  const bn = useBn();
  const { businessId } = useActiveBusiness();

  const [integrations, setIntegrations] = useState<Integration[] | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [logs, setLogs] = useState<SyncLog[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; ok: boolean } | null>(
    null,
  );

  // Business mode
  const [mode, setMode] = useState<string>("");
  const [modeBusy, setModeBusy] = useState(false);

  // API keys
  const [keys, setKeys] = useState<StorefrontKey[] | null>(null);
  const [keyName, setKeyName] = useState("");
  const [showKeyForm, setShowKeyForm] = useState(false);
  const [shownSecret, setShownSecret] = useState<{
    publishableKey: string;
    secretKey: string;
  } | null>(null);

  // Connect form
  const [storeName, setStoreName] = useState("");
  const [storeUrl, setStoreUrl] = useState("");
  const [consumerKey, setConsumerKey] = useState("");
  const [consumerSecret, setConsumerSecret] = useState("");
  const [showForm, setShowForm] = useState(false);

  const reload = useCallback(
    async (selectId?: number) => {
      if (!businessId) return;
      const result = await fetchIntegrations(businessId);
      if (!result.ok) {
        // Gated plan (403) or other failure — surface the server's message
        // instead of crashing on a non-list payload.
        setIntegrations([]);
        setMessage({ text: result.message, ok: false });
        return;
      }
      const list = result.data ?? [];
      setIntegrations(list);
      const target = selectId ?? selectedId ?? list[0]?.id;
      if (target) {
        const logsResult = await fetchSyncLogs(businessId, target);
        setLogs(logsResult.data ?? []);
        setSelectedId(target);
      }
    },
    [businessId, selectedId],
  );

  useEffect(() => {
    if (businessId) {
      void (async () => {
        const detail = await fetchBusiness(businessId);
        if (detail.ok && detail.data) {
          setMode(detail.data.business.mode);
        }
        const keyList = await fetchStorefrontKeys(businessId);
        if (!keyList.ok) {
          setKeys([]);
          setMessage({ text: keyList.message, ok: false });
          return;
        }
        setKeys(keyList.data ?? []);
      })();
    }
    return scheduleLoad(() => reload());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [businessId]);

  if (!businessId) {
    return (
      <p className="text-sm text-slate-500">
        {bn ? "আগে ব্যবসা যোগ করুন।" : "Create a business first."}
      </p>
    );
  }

  async function connect() {
    setBusy(true);
    setMessage(null);
    const result = await connectWoocommerce(businessId!, {
      name: storeName.trim(),
      storeUrl: storeUrl.trim(),
      consumerKey: consumerKey.trim(),
      consumerSecret: consumerSecret.trim(),
    });
    setBusy(false);
    setMessage({ text: result.message, ok: result.ok });
    if (result.ok && result.data) {
      setStoreName("");
      setStoreUrl("");
      setConsumerKey("");
      setConsumerSecret("");
      setShowForm(false);
      await reload(result.data.integrationId);
    }
  }

  async function action(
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
    <div className="space-y-8">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
          {bn ? "ইন্টিগ্রেশন" : "Integrations"}
        </h1>
        <p className="mt-1 text-sm text-slate-500">
          {bn
            ? "WooCommerce স্টোর বা নিজের ওয়েবসাইট যুক্ত করুন। স্টক ও মূল্য ezPos থেকে নেওয়া হয়। সংযোগের গোপন তথ্য এনক্রিপ্ট করা হয় এবং আর দেখানো হয় না।"
            : "Connect your WooCommerce store or a custom website. ezPos stays the source of truth for stock and prices; credentials are encrypted and never shown again."}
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

      {/* Business operating mode */}
      <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
        <h2 className="text-sm font-semibold text-slate-900">
          {bn ? "বিক্রির ধরন" : "Business mode"}
        </h2>
        <p className="mt-1 text-xs text-slate-500">
          {bn
            ? "অনলাইন সুবিধার জন্য অনলাইন বিক্রি চালু থাকতে হবে। শুধু দোকানে বিক্রিতে ফিরতে আগে অনলাইন স্টোরের সংযোগ বিচ্ছিন্ন করুন।"
            : "How this business sells. Online features need an online-capable mode; switching to physical-only requires disconnecting stores first."}
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          {[
            { value: "physical_only", label: "Physical shop only" },
            { value: "online_only", label: "Online only" },
            { value: "omnichannel", label: "Physical + online" },
          ].map((option) => (
            <button
              key={option.value}
              type="button"
              disabled={modeBusy}
              className={
                mode === option.value
                  ? "rounded-full bg-indigo-600 px-4 py-1.5 text-xs font-medium text-white"
                  : "rounded-full border border-slate-300 px-4 py-1.5 text-xs font-medium text-slate-600 hover:border-slate-400 disabled:opacity-50"
              }
              onClick={() => {
                setModeBusy(true);
                void (async () => {
                  // Dedicated PATCH /mode endpoint — the operating model is
                  // configuration, so this works even in read-only mode.
                  const result = await updateBusinessMode(
                    businessId!,
                    option.value as BusinessMode,
                  );
                  setModeBusy(false);
                  setMessage({ text: result.message, ok: result.ok });
                  if (result.ok) setMode(option.value);
                })();
              }}
            >
              {mt(bn, option.label)}
            </button>
          ))}
        </div>
      </div>

      {/* Storefront API keys */}
      <div className="rounded-2xl border border-slate-200 bg-white shadow-sm">
        <div className="flex items-center justify-between border-b border-slate-100 px-5 py-3">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">
              {bn ? "API কী" : "API keys"}
            </h2>
            <p className="text-xs text-slate-500">
              {bn
                ? "নিজের ওয়েবসাইটের জন্য দেখুন"
                : "For custom websites — see the"}{" "}
              <a
                href="/developers"
                className="font-medium text-indigo-700 hover:underline"
              >
                {bn ? "ডেভেলপার নির্দেশিকা" : "developer documentation"}
              </a>
              .
            </p>
          </div>
          <Button
            size="sm"
            variant="outline"
            onClick={() => setShowKeyForm((v) => !v)}
          >
            {showKeyForm ? mt(bn, "Cancel") : mt(bn, "Create API key")}
          </Button>
        </div>

        {shownSecret ? (
          <div className="border-b border-slate-100 bg-indigo-50/60 px-5 py-4">
            <p className="text-sm font-semibold text-indigo-900">
              {bn
                ? "গোপন কী একবারই দেখানো হবে। এখনই সংরক্ষণ করুন"
                : "Secret key — shown once, store it now"}
            </p>
            <pre className="mt-2 overflow-x-auto rounded-lg bg-white p-3 text-xs text-slate-800">
              {`Publishable (browser): ${shownSecret.publishableKey}
Secret (server only):  ${shownSecret.secretKey}`}
            </pre>
          </div>
        ) : null}

        {showKeyForm ? (
          <div className="space-y-3 border-b border-slate-100 bg-slate-50 px-5 py-4">
            <TextField
              id="api-key-name"
              label={bn ? "কী-এর নাম" : "Key name"}
              value={keyName}
              onChange={(event) => setKeyName(event.target.value)}
              placeholder={bn ? "আমার ওয়েবসাইট" : "My website"}
            />
            <Button
              disabled={busy || keyName.trim().length < 2}
              onClick={() => {
                setBusy(true);
                setMessage(null);
                void (async () => {
                  const result = await createStorefrontKey(businessId!, {
                    name: keyName.trim(),
                    scopes: [
                      "products:read",
                      "inventory:read",
                      "orders:read",
                      "orders:write",
                    ],
                  });
                  setBusy(false);
                  if (result.ok && result.data) {
                    setShownSecret({
                      publishableKey: result.data.publishableKey,
                      secretKey: result.data.secretKey,
                    });
                    setKeyName("");
                    setShowKeyForm(false);
                    const list = await fetchStorefrontKeys(businessId!);
                    setKeys(list.data ?? []);
                  } else {
                    setMessage({ text: result.message, ok: false });
                  }
                })();
              }}
            >
              {busy ? mt(bn, "Creating…") : mt(bn, "Create key")}
            </Button>
          </div>
        ) : null}

        {keys === null ? (
          <p className="px-5 py-6 text-sm text-slate-500">
            {bn ? "লোড হচ্ছে…" : "Loading…"}
          </p>
        ) : keys.length === 0 ? (
          <p className="px-5 py-6 text-sm text-slate-500">
            {bn
              ? "এখনও API কী নেই। ওয়েবসাইট যুক্ত করতে একটি তৈরি করুন।"
              : "No API keys yet. Create one to connect a custom website."}
          </p>
        ) : (
          <ul className="divide-y divide-slate-100">
            {keys.map((key) => (
              <li
                key={key.id}
                className="flex flex-wrap items-center justify-between gap-3 px-5 py-3"
              >
                <div>
                  <p className="text-sm font-medium text-slate-900">
                    {key.name}
                    <span className="ml-2 rounded-full bg-slate-100 px-2 py-0.5 text-xs font-normal text-slate-600">
                      {key.environment}
                    </span>
                  </p>
                  <p className="mt-0.5 font-mono text-xs text-slate-500">
                    {key.publishableKey}
                  </p>
                  <p className="text-xs text-slate-400">
                    {key.requestCount.toLocaleString()}{" "}
                    {bn ? "অনুরোধ" : "requests"}
                    {key.lastUsedAt
                      ? ` · last used ${new Date(key.lastUsedAt).toLocaleString()}`
                      : ""}
                  </p>
                </div>
                {key.revokedAt ? (
                  <span className="text-xs font-medium text-slate-400">
                    {bn ? "বাতিল" : "revoked"}
                  </span>
                ) : (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => {
                      setBusy(true);
                      void (async () => {
                        const result = await revokeStorefrontKey(
                          businessId!,
                          key.id,
                        );
                        setBusy(false);
                        setMessage({ text: result.message, ok: result.ok });
                        const list = await fetchStorefrontKeys(businessId!);
                        setKeys(list.data ?? []);
                      })();
                    }}
                  >
                    {bn ? "বাতিল করুন" : "Revoke"}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="rounded-2xl border border-slate-200 bg-white shadow-sm">
        <div className="flex items-center justify-between border-b border-slate-100 px-5 py-3">
          <h2 className="text-sm font-semibold text-slate-900">
            {bn ? "যুক্ত স্টোর" : "Connected stores"}
          </h2>
          <Button
            size="sm"
            variant="outline"
            onClick={() => setShowForm((v) => !v)}
          >
            {showForm ? mt(bn, "Cancel") : mt(bn, "Connect WooCommerce")}
          </Button>
        </div>

        {showForm ? (
          <div className="space-y-4 border-b border-slate-100 bg-slate-50 px-5 py-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <TextField
                id="wc-name"
                label={bn ? "স্টোরের নাম" : "Store name"}
                value={storeName}
                onChange={(event) => setStoreName(event.target.value)}
                placeholder={
                  bn ? "আমার WooCommerce স্টোর" : "My WooCommerce store"
                }
              />
              <TextField
                id="wc-url"
                label={bn ? "স্টোরের লিংক" : "Store URL"}
                value={storeUrl}
                onChange={(event) => setStoreUrl(event.target.value)}
                placeholder="https://mystore.com"
              />
              <TextField
                id="wc-key"
                label={bn ? "কনজিউমার কী" : "Consumer key"}
                value={consumerKey}
                onChange={(event) => setConsumerKey(event.target.value)}
                hint={
                  bn
                    ? "WooCommerce → Settings → Advanced → REST API। WordPress পাসওয়ার্ড দেবেন না।"
                    : "WooCommerce → Settings → Advanced → REST API. Never your WordPress password."
                }
              />
              <TextField
                id="wc-secret"
                label={bn ? "কনজিউমার সিক্রেট" : "Consumer secret"}
                type="password"
                value={consumerSecret}
                onChange={(event) => setConsumerSecret(event.target.value)}
              />
            </div>
            <Button onClick={connect} disabled={busy}>
              {busy ? mt(bn, "Connecting…") : mt(bn, "Connect store")}
            </Button>
          </div>
        ) : null}

        {integrations === null ? (
          <p className="px-5 py-6 text-sm text-slate-500">
            {bn ? "লোড হচ্ছে…" : "Loading…"}
          </p>
        ) : integrations.length === 0 ? (
          <p className="px-5 py-6 text-sm text-slate-500">
            {bn ? "এখনও কোনো স্টোর যুক্ত হয়নি।" : "No stores connected yet."}
          </p>
        ) : (
          <ul className="divide-y divide-slate-100">
            {integrations.map((integration) => (
              <li
                key={integration.id}
                className={
                  selectedId === integration.id
                    ? "bg-indigo-50/50 px-5 py-4"
                    : "px-5 py-4"
                }
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <button
                    type="button"
                    className="text-left"
                    onClick={() => {
                      setSelectedId(integration.id);
                      setLogs([]);
                      void reload(integration.id);
                    }}
                  >
                    <p className="text-sm font-medium text-slate-900">
                      {integration.name}
                    </p>
                    <p className="text-xs text-slate-500">
                      {integration.storeUrl} {bn ? "· শেষ সিঙ্ক" : "· last sync"}{" "}
                      {integration.lastSyncAt
                        ? new Date(integration.lastSyncAt).toLocaleString()
                        : "never"}
                    </p>
                  </button>
                  <div className="flex items-center gap-2">
                    <span className={statusStyle[integration.status] ?? ""}>
                      {tr(bn, integration.status)}
                    </span>
                    {integration.status === "connected" ? (
                      <>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() =>
                            action(
                              () => syncProducts(businessId!, integration.id),
                              integration.id,
                            )
                          }
                        >
                          {bn ? "পণ্য সিঙ্ক করুন" : "Sync products"}
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() =>
                            action(
                              () => syncStock(businessId!, integration.id),
                              integration.id,
                            )
                          }
                        >
                          {bn ? "স্টক পাঠান" : "Push stock"}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy}
                          onClick={() =>
                            action(
                              () =>
                                disconnectIntegration(
                                  businessId!,
                                  integration.id,
                                ),
                              integration.id,
                            )
                          }
                        >
                          {bn ? "সংযোগ বিচ্ছিন্ন করুন" : "Disconnect"}
                        </Button>
                      </>
                    ) : null}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="rounded-2xl border border-slate-200 bg-white shadow-sm">
        <h2 className="border-b border-slate-100 px-5 py-3 text-sm font-semibold text-slate-900">
          {bn ? "সিঙ্কের ইতিহাস" : "Synchronization log"}{" "}
          {selectedId ? "" : "— select a store"}
        </h2>
        {logs.length === 0 ? (
          <p className="px-5 py-6 text-sm text-slate-500">
            {selectedId
              ? mt(bn, "No sync activity yet.")
              : mt(bn, "No store selected.")}
          </p>
        ) : (
          <ul className="max-h-96 divide-y divide-slate-100 overflow-y-auto">
            {logs.map((log) => (
              <li
                key={log.id}
                className="flex items-baseline justify-between gap-4 px-5 py-2.5 text-sm"
              >
                <span className="flex-1">
                  <span
                    className={
                      log.status === "success"
                        ? "font-medium text-green-700"
                        : "font-medium text-red-600"
                    }
                  >
                    {log.jobType}
                  </span>
                  {log.message ? (
                    <span className="ml-2 text-slate-500">{log.message}</span>
                  ) : null}
                </span>
                <span className="whitespace-nowrap text-xs text-slate-400">
                  {new Date(log.createdAt).toLocaleString()}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
