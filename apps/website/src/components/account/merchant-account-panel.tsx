"use client";
import { useState } from "react";
import { useBn } from "../locale";
import {
  recoverPayment,
  createMerchantAccount,
  type MerchantAccountStatus,
} from "@/lib/api/integrations";

export function MerchantAccountPanel({
  business,
  site,
  status,
  disabled,
  wait,
  updated,
}: {
  business: number;
  site: number;
  status: MerchantAccountStatus;
  disabled: boolean;
  wait: (value: boolean) => void;
  updated: (value: MerchantAccountStatus) => void;
}) {
  const bn = useBn();
  const t = (en: string, bd: string) => (bn ? bd : en);
  const [error, fail] = useState("");
  const [result, report] = useState("");
  const live = status.mode === "live";
  const field = "mt-1 block w-full rounded-lg border border-slate-300 bg-white p-2";
  return (
    <section className="space-y-2 rounded-xl border border-slate-200 p-4 text-sm">
      <h4 className="font-semibold">
        SSLCommerz · {live ? t("Live", "লাইভ") : t("Sandbox", "স্যান্ডবক্স")}
      </h4>
      {status.state === "configured" ? (
        <p role="status">
          {t(
            "Credentials saved for this business. Verify a payment and settlement before going live.",
            "এই ব্যবসার তথ্য সংরক্ষিত। চালুর আগে পেমেন্ট ও টাকা জমা যাচাই করুন।",
          )}
        </p>
      ) : status.state === "incompatible" ? (
        <p role="alert">
          {t(
            "Payments are blocked. This merchant account uses the wrong mode for this environment. Ask your administrator to review it.",
            "পেমেন্ট বন্ধ আছে। এই পরিবেশের সঙ্গে মার্চেন্ট অ্যাকাউন্টের মোড মিলছে না। অ্যাডমিনকে যাচাই করতে বলুন।",
          )}
        </p>
      ) : status.state === "disabled" ? (
        <p>
          {t(
            "This account is disabled. Ask your administrator to review the existing account.",
            "অ্যাকাউন্টটি বন্ধ। অ্যাডমিনকে বর্তমান অ্যাকাউন্টটি যাচাই করতে বলুন।",
          )}
        </p>
      ) : (
        <p>
          {status.simulated
            ? t("Simulated payments only. No money moves.", "শুধু পরীক্ষামূলক পেমেন্ট। টাকা লেনদেন হয় না।")
            : t(
                "A merchant account is required for online payments.",
                "অনলাইন পেমেন্টে মার্চেন্ট অ্যাকাউন্ট প্রয়োজন।",
              )}
        </p>
      )}
      {!status.callbackReady && (
        <p className="text-amber-900">
          {t(
            "The backend needs an HTTPS callback address for gateway notifications.",
            "পেমেন্টের খবর পেতে সার্ভারে HTTPS কলব্যাক ঠিকানা প্রয়োজন।",
          )}
        </p>
      )}
      {status.state === "configured" && (
        <details>
          <summary className="cursor-pointer font-medium text-indigo-700">
            {t("Payment notification missing?", "পেমেন্টের খবর আসেনি?")}
          </summary>
          <form
            className="space-y-2 pt-2"
            onSubmit={async (e) => {
              e.preventDefault();
              if (disabled) return;
              const orderId = Number(new FormData(e.currentTarget).get("orderId"));
              wait(true);
              report("");
              try {
                const value = await recoverPayment(business, site, orderId);
                const state = value.data?.state;
                report(
                  !value.ok || !state
                    ? t(
                        "Could not confirm payment. Check the order ID and merchant statement before retrying.",
                        "পেমেন্ট নিশ্চিত হয়নি। অর্ডার আইডি ও মার্চেন্টের স্টেটমেন্ট মিলিয়ে নিন।",
                      )
                    : state === "paid"
                      ? t(
                          "Payment verified. Check Online orders before shipping.",
                          "পেমেন্ট যাচাই হয়েছে। পাঠানোর আগে অনলাইন অর্ডার দেখুন।",
                        )
                      : state === "recorded"
                        ? t(
                            "Payment already recorded. Review the order status.",
                            "পেমেন্ট আগেই নথিভুক্ত। অর্ডারের অবস্থা দেখুন।",
                          )
                        : t(
                            "Review required. Hold delivery and check the provider statement.",
                            "যাচাই প্রয়োজন। ডেলিভারি বন্ধ রেখে স্টেটমেন্ট মিলিয়ে নিন।",
                          ),
                );
              } finally {
                wait(false);
              }
            }}
          >
            <p>
              {t(
                "Recheck one transaction with SSLCommerz. A verified payment can confirm the order. This never starts another charge.",
                "SSLCommerz-এ লেনদেন যাচাই করুন। সঠিক পেমেন্ট অর্ডার নিশ্চিত করতে পারে। আবার টাকা কাটা হবে না।",
              )}
            </p>
            <label>
              {t("Website order ID", "ওয়েবসাইট অর্ডার আইডি")}
              <input
                type="number"
                required
                min={1}
                max={2147483647}
                name="orderId"
                className={field}
                disabled={disabled}
                onChange={() => report("")}
              />
            </label>
            <button disabled={disabled} className="rounded-lg border bg-white px-3 py-2 font-medium">
              {t("Verify existing payment", "আগের পেমেন্ট যাচাই করুন")}
            </button>
            <p role="status">{result}</p>
          </form>
        </details>
      )}
      {status.state === "missing" && (
        <details>
          <summary className="cursor-pointer font-medium text-indigo-700">
            {t("Set up SSLCommerz", "SSLCommerz সেট আপ করুন")}
          </summary>
          <form
            autoComplete="off"
            className="mt-3 space-y-3"
            onSubmit={async (e) => {
              e.preventDefault();
              if (disabled) return;
              const form = e.currentTarget;
              const data = new FormData(form);
              if (!data.has("confirm")) return;
              wait(true);
              fail("");
              const pending = createMerchantAccount(
                business,
                site,
                status.mode,
                String(data.get("storeId")).trim(),
                String(data.get("storePassword")),
              );
              form.reset();
              try {
                const result = await pending;
                if (result.ok && result.data?.state === "configured") updated(result.data);
                else fail(result.message);
              } finally {
                wait(false);
              }
            }}
          >
            <p>
              {t(
                "Use this business’s own credentials. The account is shared across its websites and POS. Saving here is separate from saving checkout settings.",
                "এই ব্যবসার মার্চেন্ট তথ্য দিন। ব্যবসার সব ওয়েবসাইট ও POS একই অ্যাকাউন্ট ব্যবহার করবে। চেকআউট সেটিংস আলাদাভাবে সংরক্ষণ করুন।",
              )}
            </p>
            <label className="block">
              {t("Store ID", "স্টোর আইডি")}
              <input
                required
                name="storeId"
                maxLength={128}
                autoComplete="off"
                disabled={disabled}
                className={field}
              />
            </label>
            <label className="block">
              {t("Store password", "স্টোর পাসওয়ার্ড")}
              <input
                required
                name="storePassword"
                type="password"
                autoComplete="new-password"
                maxLength={512}
                disabled={disabled}
                className={field}
              />
            </label>
            <label className="flex items-start gap-2">
              <input required className="mt-1" name="confirm" type="checkbox" disabled={disabled} />
              {live
                ? t(
                    "I confirm this is the live merchant account for this business.",
                    "এটি এই ব্যবসার লাইভ মার্চেন্ট অ্যাকাউন্ট।",
                  )
                : t(
                    "I am using SSLCommerz sandbox credentials.",
                    "আমি SSLCommerz স্যান্ডবক্স তথ্য ব্যবহার করছি।",
                  )}
            </label>
            <button
              type="submit"
              disabled={disabled || (live && !status.callbackReady)}
              className="rounded-lg bg-indigo-700 px-4 py-2 text-white disabled:opacity-50"
            >
              {t("Save merchant account", "মার্চেন্ট অ্যাকাউন্ট সংরক্ষণ করুন")}
            </button>
            {error && (
              <p role="alert" className="text-red-800">
                {error}
              </p>
            )}
          </form>
        </details>
      )}
    </section>
  );
}
