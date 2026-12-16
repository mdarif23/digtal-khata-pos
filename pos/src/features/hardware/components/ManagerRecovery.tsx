import { useEffect, useState } from "react";
import api from "@/api/axios";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

type Health = {
  location: number;
  agent: number | null;
  sampled: string | null;
  pending: number | null;
  oldest: string | null;
  push: string | null;
  pull: string | null;
  failures: number | null;
  duplicates: number;
  conflicts: number;
  payments: number;
  variances: number;
  updates: number;
};
type Result = {
  state: string;
  terminal: number | null;
  invoice: string | null;
  verifiable: boolean;
  reason: string | null;
  revision: string;
  delivery: string | null;
  last: { action: string; created_at: string } | null;
};
const endpoint = "/sync/recovery";
const labels: Record<string, [string, string]> = {
  device_pending: [
    "Offline allowance open · check the original device and cash",
    "অফলাইন বরাদ্দ খোলা · মূল ডিভাইস ও নগদ যাচাই করুন",
  ],
  device_ack: [
    "Sale recorded · waiting for device acknowledgement",
    "বিক্রয় হয়েছে · ডিভাইসের নিশ্চিতকরণ বাকি",
  ],
  confirmed: ["Receipt confirmed", "রসিদ নিশ্চিত"],
  unapplied: [
    "Not applied · check the original slip",
    "বিক্রয় হয়নি · মূল স্লিপ দেখুন",
  ],
  applied_review: [
    "Sale recorded · review required",
    "বিক্রয় হয়েছে · যাচাই প্রয়োজন",
  ],
  awaiting_ack: [
    "Sale recorded · waiting for cloud confirmation",
    "বিক্রয় হয়েছে · ক্লাউডের অপেক্ষায়",
  ],
  sale_pending: ["Sale not yet confirmed", "বিক্রয় এখনও নিশ্চিত নয়"],
  payment_uncertain: [
    "Payment uncertain · check with the provider",
    "পেমেন্ট অনিশ্চিত · প্রদানকারীর কাছে যাচাই করুন",
  ],
  payment_rejected: [
    "Payment rejected or cancelled",
    "পেমেন্ট প্রত্যাখ্যাত বা বাতিল",
  ],
  cancelled: ["Sale cancelled", "বিক্রয় বাতিল"],
  refunded: ["Refund recorded", "ফেরত নথিভুক্ত"],
  stock: ["Stock mismatch", "স্টক মিলছে না"],
  batch_shortfall: ["Batch shortfall", "ব্যাচে ঘাটতি"],
  allocation_exceeded: ["Allowance exceeded", "বরাদ্দ অতিক্রম করেছে"],
  negative_stock_open_mode: ["Negative stock", "ঋণাত্মক স্টক"],
  delivery_fee_mismatch: ["Delivery fee mismatch", "ডেলিভারি ফি মিলছে না"],
  review: ["Manager review", "ম্যানেজারের যাচাই"],
};
const stamp = (value: string | null) =>
  value ? new Date(value).toLocaleString() : "—";
const minutes = (value: string) =>
  Math.max(0, Math.floor((Date.now() - Date.parse(value)) / 60000));

export function ManagerRecovery({
  location,
  terminal,
  bn,
}: {
  location: string;
  terminal: number | undefined;
  bn: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="rounded-lg border bg-background p-3"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary className="cursor-pointer font-semibold">
        {bn ? "রসিদ ও পেমেন্ট যাচাই" : "Receipt and payment recovery"}
      </summary>
      {open && <Panel location={location} terminal={terminal} bn={bn} />}
    </details>
  );
}

function Panel({
  location,
  terminal,
  bn,
}: {
  location: string;
  terminal: number | undefined;
  bn: boolean;
}) {
  const t = (en: string, bd: string) => (bn ? bd : en);
  const [health, setHealth] = useState<Health>();
  const [failed, setFailed] = useState(false);
  const [refresh, reload] = useState(0);
  const [growing, growth] = useState(false);
  const [reference, edit] = useState("");
  const [result, show] = useState<Result>();
  const [busy, wait] = useState(false);
  const [message, notify] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    let previous: number | null = null;
    async function update() {
      try {
        const {
          data: { data },
        } = await api.get<{ data: Health }>(endpoint, {
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if (String(data.location) !== location) throw Error();
        growth(
          previous != null && data.pending != null && data.pending > previous,
        );
        previous = data.pending;
        setHealth(data);
        setFailed(false);
      } catch {
        if (!controller.signal.aborted) {
          setFailed(true);
          setHealth(undefined);
        }
      } finally {
        if (!controller.signal.aborted)
          timer = window.setTimeout(update, 60000);
      }
    }
    void update();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [location, refresh]);

  async function record(
    decision:
      | "inspect"
      | "verify"
      | "escalate"
      | "update_failed"
      | "update_restored",
  ) {
    const flag = decision.startsWith("update_");
    wait(true);
    notify("");
    if (!flag) show(undefined);
    try {
      const payload = flag
        ? { terminal }
        : {
            reference: reference.trim(),
            revision: decision === "inspect" ? undefined : result?.revision,
          };
      const {
        data: { data },
      } = await api.post<{ data: Result }>(endpoint, {
        ...payload,
        request: crypto.randomUUID(),
        decision,
      });
      if (flag) {
        reload((n) => n + 1);
        notify(t("Device report saved.", "ডিভাইস রিপোর্ট সংরক্ষিত।"));
      } else show(data);
    } catch (error) {
      const status = (error as { response?: { status?: number } }).response
        ?.status;
      notify(
        status === 404
          ? t(
              "No match here. Check the branch and original device.",
              "এখানে পাওয়া যায়নি। শাখা ও মূল ডিভাইস দেখুন।",
            )
          : status === 409
            ? t(
                "Evidence changed or ambiguous. Check the reference again.",
                "তথ্য বদলেছে বা অস্পষ্ট। আবার যাচাই করুন।",
              )
            : t(
                "Reconnect with manager access and check again.",
                "ম্যানেজার হিসেবে সংযোগ করে আবার দেখুন।",
              ),
      );
    } finally {
      wait(false);
    }
  }
  const h = health;
  const alerts = h
    ? [
        growing && t("Queue growing", "সারি বাড়ছে"),
        h.pending &&
          h.oldest &&
          minutes(h.oldest) >= 5 &&
          t("Confirmation overdue", "নিশ্চিতকরণ বাকি"),
        (h.agent || h.sampled) &&
          (!h.sampled || minutes(h.sampled) >= 2) &&
          t("Shop report stale", "পুরোনো রিপোর্ট"),
        (h.agent || h.sampled) &&
          (!h.pull || minutes(h.pull) >= 15) &&
          t("Check stock freshness", "স্টক যাচাই করুন"),
        h.duplicates > 0 &&
          t("Possible duplicate effects", "সম্ভাব্য নকল লেনদেন") +
            " · " +
            h.duplicates,
        h.variances > 0 &&
          t("Register differences (24h)", "ক্যাশের অমিল (২৪ ঘণ্টা)") +
            " · " +
            h.variances,
        h.updates > 0 &&
          t("Reported update failures", "আপডেট ব্যর্থ") + " · " + h.updates,
      ].filter(Boolean)
    : [];
  return (
    <div className="mt-3 space-y-3">
      <div>
        {t("Branch", "শাখা")} #{location} · {t("Counter", "কাউন্টার")}{" "}
        {terminal ?? "—"} · {t("Shop server", "দোকান সার্ভার")}{" "}
        {h?.agent ?? "—"}
      </div>
      {failed && (
        <p role="alert">{t("Status unavailable", "তথ্য পাওয়া যায়নি")}</p>
      )}
      {h && (
        <>
          <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {[
              [t("Last upload", "শেষ আপলোড"), stamp(h.push)],
              [t("Stock refresh", "স্টক হালনাগাদ"), stamp(h.pull)],
              [t("Shop queue", "দোকানের সারি"), h.pending],
              [
                t("Oldest (min)", "প্রাচীনতম (মিনিট)"),
                h.oldest ? minutes(h.oldest) : null,
              ],
              [t("Upload failures", "আপলোড ব্যর্থ"), h.failures],
              [t("Open reviews", "অমীমাংসিত"), h.conflicts],
              [t("Unresolved payments", "অনিশ্চিত পেমেন্ট"), h.payments],
              [t("Shop sample", "দোকানের রিপোর্ট"), stamp(h.sampled)],
            ].map(([label, value]) => (
              <div key={label} className="rounded border p-2">
                <dt className="text-xs text-muted-foreground">{label}</dt>
                <dd className="font-medium">{value ?? "—"}</dd>
              </div>
            ))}
          </dl>
          {alerts.length > 0 && (
            <p
              role="alert"
              className="font-medium text-amber-700 dark:text-amber-300"
            >
              {alerts.join(" · ")}
            </p>
          )}
        </>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          type="button"
          variant="outline"
          onClick={() => reload((n) => n + 1)}
        >
          {t("Refresh", "হালনাগাদ")}
        </Button>
        {terminal && (
          <>
            <Button
              size="sm"
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => void record("update_failed")}
            >
              {t("Report update failure", "আপডেট ব্যর্থ জানান")} #{terminal}
            </Button>
            <Button
              size="sm"
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => void record("update_restored")}
            >
              {t("Update restored", "আপডেট ঠিক হয়েছে")} #{terminal}
            </Button>
          </>
        )}
      </div>
      <p>
        {t(
          "Check the original slip before collecting. Never retry an uncertain payment. These actions only record your review.",
          "মূল স্লিপ দেখুন। অনিশ্চিত পেমেন্ট আবার নেবেন না। এখানে শুধু যাচাই নথিভুক্ত হয়।",
        )}
      </p>
      <form
        className="flex flex-wrap gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy && reference.trim()) void record("inspect");
        }}
      >
        <Input
          className="min-w-40 flex-1"
          aria-label={t("Receipt reference", "রসিদ রেফারেন্স")}
          placeholder={t(
            "Invoice, slip or operation ID",
            "চালান, স্লিপ বা অপারেশন আইডি",
          )}
          value={reference}
          disabled={busy}
          maxLength={160}
          onChange={(e) => {
            edit(e.target.value);
            show(undefined);
            notify("");
          }}
        />
        <Button type="submit" disabled={busy || !reference.trim()}>
          {t("Check receipt", "রসিদ দেখুন")}
        </Button>
      </form>
      {message && <p role="status">{message}</p>}
      {result && (
        <div className="space-y-2 rounded border p-3" aria-live="polite">
          <p className="font-semibold">
            {labels[result.state]?.[bn ? 1 : 0]}{" "}
            {result.reason && " · " + labels[result.reason]?.[bn ? 1 : 0]}
          </p>
          <p>
            {t("Counter", "কাউন্টার")} {result.terminal ?? "—"} ·{" "}
            {t("Invoice", "চালান")} {result.invoice ?? "—"}
          </p>
          {result.last && (
            <p>
              {result.last.action === "recovery.verify"
                ? t("Verification recorded", "যাচাই নথিভুক্ত")
                : t("Escalation recorded", "পর্যালোচনা নথিভুক্ত")}{" "}
              · {stamp(result.last.created_at)}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            {result.verifiable && (
              <Button
                type="button"
                disabled={busy}
                onClick={() => void record("verify")}
              >
                {t("Record verified outcome", "যাচাই সংরক্ষণ")}
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => void record("escalate")}
            >
              {t("Record escalation", "পর্যালোচনা সংরক্ষণ")}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
