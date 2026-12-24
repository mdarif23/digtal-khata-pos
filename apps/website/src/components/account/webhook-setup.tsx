import type { ChannelAccess } from "@/lib/api/account";
import type { WebhookEndpoint } from "@/lib/api/webhooks";
import { panel, primary, input, action } from "./webhook-styles";
import { useState } from "react";
import { catalog, scopeFor, exampleData } from "@/lib/webhook-catalog";
import { useBn } from "../locale";
type Props = {
  access: ChannelAccess;
  existing: WebhookEndpoint | undefined;
  busy: boolean;
  cancel: () => void;
  submit: (path: string, body: unknown) => Promise<void>;
};
export function HookSetup({ busy, access, existing, cancel, submit }: Props) {
  const bn = useBn(),
    t = (en: string, bd: string) => (bn ? bd : en);
  const [step, go] = useState(existing ? 1 : 0),
    [events, set] = useState<string[]>(
      existing?.events.includes("*") ? catalog.slice(0, 6).map((x) => x[0]) : (existing?.events ?? []),
    );
  const [name, label] = useState(existing?.name ?? ""),
    [url, address] = useState(existing?.url ?? ""),
    [description, note] = useState(existing?.description ?? ""),
    [environment, mode] = useState(existing?.environment ?? "test");
  const [scope, select] = useState(
    existing?.integrationId
      ? "s" + existing.integrationId
      : existing?.locationId
        ? "b" + existing.locationId
        : access.sharedKeys
          ? "all"
          : "",
  );
  const available = catalog.filter(
    ([k]) =>
      (scope === "all" || scopeFor(k) !== "business") &&
      (access.sharedKeys || !k.startsWith("customer.")),
  );
  const chosen = events.filter((k) => available.some((x) => x[0] === k));
  const groups = [...new Set(available.map(([k]) => k.split(".")[0]))];
  const toggle = (items: string[], on: boolean) =>
    set(on ? [...new Set([...events, ...items])] : events.filter((k) => !items.includes(k)));
  const steps = [
    t("Purpose", "উদ্দেশ্য"),
    t("Destination", "গন্তব্য"),
    t("Events", "ইভেন্ট"),
    t("Review & sign", "পর্যালোচনা ও স্বাক্ষর"),
  ];
  return (
    <form
      className={panel + " space-y-4"}
      onSubmit={(e) => {
        e.preventDefault();
        if (step < 3) {
          if (step > 0) go(step + 1);
          return;
        }
        const settings = { name: name.trim(), description, events: chosen };
        void (existing
          ? submit("/" + existing.id + "/settings", {
              action: "edit",
              revision: existing.revision,
              ...settings,
            })
          : submit("", {
              url,
              environment,
              ...settings,
              ...(scope === "all"
                ? {}
                : { [scope.startsWith("s") ? "integrationId" : "locationId"]: Number(scope.slice(1)) }),
            }));
      }}
    >
      <h2 className="text-lg font-semibold">
        {step + 1} / 4 · {steps[step]}
      </h2>
      {step === 0 && (
        <div className="grid gap-3 sm:grid-cols-2">
          {[
            [t("Commercial website", "ওয়েবসাইট"), "order|inventory"],
            [t("Inventory", "মজুত"), "inventory|product"],
            [t("Accounting", "হিসাব"), "payment|refund"],
            [t("Delivery management", "ডেলিভারি"), "shipment|fulfillment"],
            [t("Automation", "অটোমেশন"), "order|integration"],
            [t("Custom application", "অন্যান্য"), ""],
          ].map(([title, groups]) => (
            <button
              key={title}
              type="button"
              className={action}
              onClick={() => {
                set(
                  catalog.filter(([k]) => groups.split("|").includes(k.split(".")[0])).map(([k]) => k),
                );
                go(1);
              }}
            >
              {title}
            </button>
          ))}
        </div>
      )}
      {step === 1 && (
        <>
          <label className="block">
            {t("Name", "নাম")}
            <input
              className={input + " w-full"}
              required
              maxLength={100}
              value={name}
              onChange={(e) => label(e.target.value)}
            />
          </label>
          <label className="block">
            {t("Description (optional)", "বিবরণ (ঐচ্ছিক)")}
            <input
              className={input + " w-full"}
              maxLength={300}
              value={description}
              onChange={(e) => note(e.target.value)}
            />
          </label>
          <label className="block">
            HTTPS URL
            <input
              className={input + " w-full"}
              type="url"
              placeholder="https://shop.example.com/ezpos"
              required
              maxLength={500}
              pattern={existing ? undefined : "https://.+"}
              disabled={!!existing}
              value={url}
              onChange={(e) => address(e.target.value)}
            />
          </label>
          <label className="block">
            {t("Environment", "পরিবেশ")}
            <select
              className={input}
              disabled={!!existing}
              value={environment}
              onChange={(e) => mode(e.target.value)}
            >
              <option value="test">{t("Test · samples only", "পরীক্ষা · শুধু নমুনা")}</option>
              <option value="live">{t("Live · after activation", "লাইভ · সক্রিয় করার পর")}</option>
            </select>
          </label>
          <label className="block">
            {t("Who can send data?", "তথ্যের উৎস")}
            <select
              className={input}
              disabled={!!existing}
              required
              value={scope}
              onChange={(e) => select(e.target.value)}
            >
              <option value="">{t("Choose a scope", "উৎস বাছুন")}</option>
              {access.sharedKeys && <option value="all">{t("Entire business", "পুরো ব্যবসা")}</option>}
              {access.webhookSites?.map((s) => (
                <option key={s.id} value={"s" + s.id}>
                  {t("Site", "সাইট")} · {s.name}
                </option>
              ))}
              {access.sources.map((s) => (
                <option key={s.id} value={"b" + s.id}>
                  {t("Branch", "শাখা")} · {s.name}
                </option>
              ))}
            </select>
          </label>
          {existing && (
            <p>
              {t(
                "To change URL, environment or scope, add and verify a replacement endpoint, then archive this one.",
                "ঠিকানা বা উৎস পরিবর্তনে নতুন সংযোগ যাচাই করে পুরোনোটি আর্কাইভ করুন।",
              )}
            </p>
          )}
        </>
      )}
      {step === 2 && (
        <>
          {groups.map((g) => {
            const list = available.filter(([k]) => k.startsWith(g + "."));
            return (
              <fieldset className="border-t border-slate-100 py-3" key={g}>
                <legend className="font-semibold capitalize">
                  <label>
                    <input
                      type="checkbox"
                      checked={list.every(([k]) => chosen.includes(k))}
                      onChange={(e) =>
                        toggle(
                          list.map(([k]) => k),
                          e.target.checked,
                        )
                      }
                    />{" "}
                    {g}
                  </label>
                </legend>
                <div className="grid gap-3 md:grid-cols-2">
                  {list.map(([k, en, bd]) => (
                    <label key={k}>
                      <input
                        type="checkbox"
                        checked={chosen.includes(k)}
                        onChange={(e) => toggle([k], e.target.checked)}
                      />{" "}
                      {t(en, bd)} <code className="block text-xs text-slate-600">{k}</code>
                    </label>
                  ))}
                </div>
              </fieldset>
            );
          })}
        </>
      )}
      {step === 3 && (
        <>
          <strong>
            {name} · {environment}
          </strong>
          <p>{url}</p>
          <p>{chosen.join(", ")}</p>
          <pre tabIndex={0} className="overflow-auto rounded-xl bg-slate-100 p-3">
            {JSON.stringify({ test: true, event: chosen[0], data: exampleData(chosen[0]) }, null, 2)}
          </pre>
          <p>
            {existing
              ? t(
                  "Removing an event cancels its queued deliveries.",
                  "ইভেন্ট সরালে অপেক্ষমাণ ডেলিভারি বাতিল হবে।",
                )
              : t(
                  "Save the secret on your server. Verify the signature, send a sample and activate after a successful response.",
                  "সার্ভারে কী রাখুন। স্বাক্ষর যাচাই করে নমুনা পাঠান এবং সফল হলে সক্রিয় করুন।",
                )}
          </p>
        </>
      )}
      <div className="flex flex-wrap gap-2">
        {step > (existing ? 1 : 0) && (
          <button type="button" className={action} disabled={busy} onClick={() => go(step - 1)}>
            {t("Back", "পেছনে")}
          </button>
        )}
        <button type="button" className={action} disabled={busy} onClick={cancel}>
          {t("Cancel", "বাতিল")}
        </button>
        {step > 0 && (
          <button
            className={primary}
            disabled={busy || !name.trim() || !scope || (step >= 2 && !chosen.length)}
          >
            {step < 3
              ? t("Next", "পরবর্তী")
              : existing
                ? t("Save", "সংরক্ষণ")
                : t("Create and show secret", "তৈরি করে কী দেখান")}
          </button>
        )}
      </div>
    </form>
  );
}
