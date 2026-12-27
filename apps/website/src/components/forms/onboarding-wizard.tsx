"use client";
import { track } from "@/lib/events";

import { useBn } from "../locale";
import { label as t } from "@/lib/labels";
import { Intent } from "../pricing/intent";
import { useActiveBusiness } from "@/hooks/useActiveBusiness";
import { Suspense, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Check, Store } from "lucide-react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { TextField } from "@/components/forms/text-field";
import { useAuth } from "@/components/providers/auth-provider";
import {
  createLocation,
  fetchBusiness,
  fetchSubscription,
  updateBusiness,
  type BusinessMode,
} from "@/lib/api/account";

import { posUrl } from "@/lib/pos-url";

const BUSINESS_TYPES = [
  "Retail shop",
  "Grocery / mini market",
  "Clothing & footwear",
  "Electronics & appliances",
  "Cosmetics & personal care",
  "Hardware & building materials",
  "Other",
] as const;

const CURRENCIES = ["BDT", "USD", "EUR", "GBP", "INR"] as const;

const TIMEZONES = [
  "Asia/Dhaka",
  "Asia/Kolkata",
  "Asia/Dubai",
  "Asia/Singapore",
  "Europe/London",
  "America/New_York",
] as const;

const STEP_LABELS = [
  "Business",
  "First location",
  "Preferences",
  "Plan",
] as const;

type Step = 0 | 1 | 2 | 3;

function Progress({ current }: { current: Step }) {
  const bn = useBn();
  return (
    <ol
      className="flex flex-wrap items-center gap-2"
      aria-label={bn ? "সেটআপের অগ্রগতি" : "Setup progress"}
    >
      {STEP_LABELS.map((label, index) => (
        <li key={t(bn, label)} className="flex items-center gap-2">
          <span
            aria-current={index === current ? "step" : undefined}
            className={
              index < current
                ? "flex size-6 items-center justify-center rounded-full bg-indigo-600 text-white"
                : index === current
                  ? "flex size-6 items-center justify-center rounded-full border-2 border-indigo-600 text-xs font-semibold text-indigo-700"
                  : "flex size-6 items-center justify-center rounded-full border border-slate-300 text-xs text-slate-600"
            }
          >
            {index < current ? (
              <Check className="size-3.5" aria-hidden="true" />
            ) : (
              index + 1
            )}
          </span>
          <span
            className={
              index === current
                ? "text-xs font-semibold text-slate-900"
                : "hidden text-xs text-slate-500 sm:inline"
            }
          >
            {t(bn, label)}
          </span>
          {index < STEP_LABELS.length - 1 ? (
            <span aria-hidden="true" className="h-px w-4 bg-slate-300 sm:w-6" />
          ) : null}
        </li>
      ))}
    </ol>
  );
}

function OnboardingContent() {
  const bn = useBn();
  const router = useRouter();
  const searchParams = useSearchParams();
  const { status, businesses } = useAuth();
  const businessParam = Number(searchParams.get("business"));
  const active = useActiveBusiness();
  const businessId = searchParams.has("business")
    ? businesses.find((b) => b.businessId === businessParam)?.businessId
    : active.businessId;
  const [detailsSaved, confirmDetails] = useState(false);
  const [savedLocation, saved] = useState("");
  const [planFailed, fail] = useState(false);
  const [planAttempt, retryPlan] = useState(0);

  const [step, changeStep] = useState<Step>(0);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Step 1 — business info
  const [editedName, setName] = useState<string>();
  const [businessType, setBusinessType] = useState<string>(BUSINESS_TYPES[0]);
  const [country, setCountry] = useState("Bangladesh");
  const [phone, setPhone] = useState("");
  const [address, setAddress] = useState("");
  // Operating model of this business (adapts the location step's copy).
  const [mode, setMode] = useState<BusinessMode>("physical_only");
  // Step 2 — location (the stock source for whichever channels are active)
  const [locationName, setLocationName] = useState("Main Store");
  const [locationAddress, setLocationAddress] = useState("");
  // Step 3 — preferences
  const [currency, setCurrency] = useState<string>("BDT");
  const [timezone, setTimezone] = useState<string>("Asia/Dhaka");
  // Step 4 — plan
  const [planSummary, setPlanSummary] = useState<{
    planName: string | null;
    status: string;
    trial: boolean;
    currentPeriodEnd: string | null;
  } | null>(null);

  const membership = businesses.find((b) => b.businessId === businessId);
  const readOnly = membership?.subscription.accessMode === "read_only";
  function setStep(next: Step) {
    setError(null);
    changeStep(next);
  }

  useEffect(() => {
    if (status === "anonymous") router.replace("/sign-in");
  }, [status, router]);

  const name = editedName ?? membership?.businessName ?? "";

  // Load the business's operating model so the location step speaks the
  // right language (a counter for physical modes, a stock source for
  // online-only).
  useEffect(() => {
    if (!businessId) return;
    void (async () => {
      const result = await fetchBusiness(businessId);
      if (result.ok && result.data?.business.mode) {
        const loadedMode = result.data.business.mode;
        setMode(loadedMode);
        if (loadedMode === "online_only") {
          setLocationName((current) => current === "Main Store" ? "Online Store" : current);
        }
      }
    })();
  }, [businessId]);

  useEffect(() => {
    if (step !== 3 || !businessId) return;
    let stale = false;
    void (async () => {
      const result = await fetchSubscription(businessId);
      if (stale) return;
      fail(!result.ok || !result.data);
      if (result.ok && result.data) {
        setPlanSummary({
          planName: result.data.plan?.name ?? null,
          status: result.data.subscription.status,
          trial:
            result.data.subscription.trial &&
            result.data.subscription.accessMode === "full",
          currentPeriodEnd: result.data.subscription.currentPeriodEnd,
        });
      }
    })();
    return () => {
      stale = true;
    };
  }, [step, businessId, planAttempt, membership?.subscription.status, membership?.subscription.accessMode, membership?.subscription.currentPeriodEnd]);

  if (status !== "authenticated") {
    return (
      <p className="py-16 text-center text-sm text-slate-500" role="status">
        {status === "loading"
          ? bn
            ? "লোড হচ্ছে…"
            : "Loading…"
          : bn
            ? "অন্য পাতায় নিয়ে যাচ্ছি…"
            : "Redirecting…"}
      </p>
    );
  }

  if (!businessId) {
    return (
      <div className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-8 shadow-sm">
        <Alert
          tone="warning"
          title={bn ? "ব্যবসা পাওয়া যায়নি" : "No business to set up"}
          role="alert"
        >
          {bn
            ? "ড্যাশবোর্ড থেকে আপনার ব্যবসা বেছে নিন বা নতুন ব্যবসা যোগ করুন।"
            : "Select an accessible business or create one from the dashboard."}
        </Alert>
        <Button
          className="mt-6 w-full"
          onClick={() => router.push("/dashboard")}
        >
          {t(bn, "Go to dashboard")}
        </Button>
      </div>
    );
  }

  async function run(action: () => Promise<void>) {
    setError(null);
    setBusy(true);
    try {
      await action();
    } finally {
      setBusy(false);
    }
  }

  const step1 = () =>
    run(async () => {
      if (name.trim().length < 2) {
        setError(t(bn, "Enter your business name."));
        return;
      }
      const result = await updateBusiness(businessId, {
        name: name.trim(),
        businessType,
        country: country.trim() || undefined,
        phone: phone.trim() || undefined,
        address: address.trim() || undefined,
      });
      if (!result.ok) {
        setError(result.message);
        return;
      }
      confirmDetails(true);
      setStep(1);
    });

  const step2 = () =>
    run(async () => {
      if (locationName.trim().length < 2) {
        setError(t(bn, "Give this location a name (e.g. Main Store)."));
        return;
      }
      if (savedLocation === locationName.trim()) {
        setStep(2);
        return;
      }
      const result = await createLocation(businessId, {
        name: locationName.trim(),
        address: locationAddress.trim() || undefined,
      });
      if (!result.ok) {
        setError(result.message);
        return;
      }
      saved(locationName.trim());
      setStep(2);
    });

  const step3 = () =>
    run(async () => {
      const result = await updateBusiness(businessId, {
        currency,
        timezone,
      });
      if (!result.ok) {
        setError(result.message);
        return;
      }
      if (
        detailsSaved &&
        savedLocation &&
        !sessionStorage.getItem("ez-setup-" + businessId)
      ) {
        track("onboarding_completed");
        sessionStorage.setItem("ez-setup-" + businessId, "1");
      }
      setStep(3);
    });

  return (
    <div className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-8 shadow-sm">
      <div className="flex items-center gap-3">
        <span className="flex size-10 items-center justify-center rounded-lg bg-indigo-600 text-white">
          <Store className="size-5" aria-hidden="true" />
        </span>
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-slate-900">
            {t(bn, "Set up your business")}
          </h1>
          <p className="text-sm text-slate-500">
            {bn
              ? "চার ধাপে প্রস্তুতি। সংরক্ষিত তথ্য থাকবে।"
              : "Four steps. Saved changes stay in your account."}
          </p>
        </div>
      </div>

      <div className="mt-6 border-t border-slate-100 pt-6">
        <Progress current={step} />
        <Intent />
        {step > 0 && (
          <button
            type="button"
            disabled={busy}
            className="jump mt-4"
            onClick={() => {
              setPlanSummary(null);
              fail(false);
              setStep((step - 1) as Step);
            }}
          >
            ← {bn ? "পিছনে" : "Back"}
          </button>
        )}
      </div>

      {readOnly && step < 3 && (
        <div className="mt-6">
          <Alert tone="warning" title={bn ? "ব্যবসাটি এখন শুধু দেখা যাবে" : "This business is read-only"}>
            <p>{bn ? "পরিবর্তন সংরক্ষণ করতে একটি প্ল্যান সক্রিয় করুন। এরপর সেটআপে ফিরে আসুন।"
              : "Activate a plan to save changes. You can return to setup after activation."}</p>
            <Button className="mt-3" onClick={() => {
              localStorage.setItem("ezpos-active-business", String(businessId));
              router.push("/account/subscription");
            }}>{bn ? "প্ল্যান দেখুন" : "Review subscription"}</Button>
          </Alert>
        </div>
      )}
      {error ? (
        <div className="mt-6">
          <Alert tone="warning" title={t(bn, "Please check")} role="alert">
            {error}
          </Alert>
        </div>
      ) : null}

      {step === 0 ? (
        <div className="mt-6 space-y-5">
          <TextField
            id="onboarding-name"
            label="Business name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="Arif General Store"
          />
          <div>
            <label
              htmlFor="onboarding-type"
              className="block text-sm font-medium text-slate-700"
            >
              {t(bn, "Business type")}
            </label>
            <select
              id="onboarding-type"
              value={businessType}
              onChange={(event) => setBusinessType(event.target.value)}
              className="mt-1.5 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 shadow-sm focus:outline-2 focus:outline-indigo-600"
            >
              {BUSINESS_TYPES.map((type, i) => (
                <option key={type} value={type}>
                  {bn
                    ? [
                        "খুচরা দোকান",
                        "মুদি দোকান",
                        "পোশাক ও জুতা",
                        "ইলেকট্রনিকস",
                        "প্রসাধনী",
                        "হার্ডওয়্যার",
                        "অন্যান্য",
                      ][i]
                    : type}
                </option>
              ))}
            </select>
          </div>
          <TextField
            id="onboarding-country"
            label="Country"
            value={country}
            onChange={(event) => setCountry(event.target.value)}
            autoComplete="country-name"
          />
          <TextField
            id="onboarding-phone"
            label="Business phone (optional)"
            type="tel"
            value={phone}
            onChange={(event) => setPhone(event.target.value)}
            autoComplete="tel"
          />
          <TextField
            id="onboarding-address"
            label="Address (optional)"
            value={address}
            onChange={(event) => setAddress(event.target.value)}
            autoComplete="street-address"
          />
          <div className="flex gap-3">
            <Button className="flex-1" onClick={step1} disabled={busy || readOnly}>
              {busy ? t(bn, "Saving…") : t(bn, "Continue")}
            </Button>
            <Button
              variant="outline"
              onClick={() => setStep(1)}
              disabled={busy}
            >
              {t(bn, "Skip")}
            </Button>
          </div>
        </div>
      ) : null}

      {step === 1 ? (
        <div className="mt-6 space-y-5">
          <p className="text-sm text-slate-600">
            {bn
              ? "স্টক রাখার দোকান বা গুদামের নাম দিন।"
              : mode === "online_only"
                ? "Where do you store your stock? Inventory lives at a location — for an online-only business this is your warehouse or stock room, not a customer-facing shop."
                : "Where does the counter live? Stock and registers are tracked per location."}
          </p>
          <TextField
            id="onboarding-location"
            label="Location name"
            value={locationName}
            onChange={(event) => setLocationName(event.target.value)}
            placeholder={mode === "online_only" ? "Online Store" : "Main Store"}
          />
          <TextField
            id="onboarding-location-address"
            label="Location address (optional)"
            value={locationAddress}
            onChange={(event) => setLocationAddress(event.target.value)}
          />
          <div className="flex gap-3">
            <Button className="flex-1" onClick={step2} disabled={busy || readOnly}>
              {busy ? t(bn, "Saving…") : t(bn, "Continue")}
            </Button>
            <Button
              variant="outline"
              onClick={() => setStep(2)}
              disabled={busy}
            >
              {t(bn, "Skip")}
            </Button>
          </div>
        </div>
      ) : null}

      {step === 2 ? (
        <div className="mt-6 space-y-5">
          <div>
            <label
              htmlFor="onboarding-currency"
              className="block text-sm font-medium text-slate-700"
            >
              {t(bn, "Currency")}
            </label>
            <select
              id="onboarding-currency"
              value={currency}
              onChange={(event) => setCurrency(event.target.value)}
              className="mt-1.5 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 shadow-sm focus:outline-2 focus:outline-indigo-600"
            >
              {CURRENCIES.map((code) => (
                <option key={code} value={code}>
                  {code}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label
              htmlFor="onboarding-timezone"
              className="block text-sm font-medium text-slate-700"
            >
              {t(bn, "Timezone")}
            </label>
            <select
              id="onboarding-timezone"
              value={timezone}
              onChange={(event) => setTimezone(event.target.value)}
              className="mt-1.5 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 shadow-sm focus:outline-2 focus:outline-indigo-600"
            >
              {TIMEZONES.map((zone) => (
                <option key={zone} value={zone}>
                  {zone}
                </option>
              ))}
            </select>
          </div>
          <div className="flex gap-3">
            <Button className="flex-1" onClick={step3} disabled={busy || readOnly}>
              {busy ? t(bn, "Saving…") : t(bn, "Continue")}
            </Button>
            <Button
              variant="outline"
              onClick={() => setStep(3)}
              disabled={busy}
            >
              {t(bn, "Skip")}
            </Button>
          </div>
        </div>
      ) : null}

      {step === 3 ? (
        <div className="mt-6 space-y-5">
          {planSummary ? (
            <div className="rounded-xl border border-indigo-100 bg-indigo-50 p-4 text-sm text-indigo-900">
              {planSummary.trial && planSummary.status === "trialing" ? (
                <>
                  <p className="font-medium">
                    {t(bn, "Your free trial is active")}
                    {planSummary.currentPeriodEnd
                      ? (bn ? " · শেষ তারিখ " : " until ") +
                        new Date(
                          planSummary.currentPeriodEnd,
                        ).toLocaleDateString(bn ? "bn-BD" : "en-GB", {
                          timeZone: "Asia/Dhaka",
                        })
                      : ""}
                    .
                  </p>
                  <p className="mt-1 opacity-90">
                    {bn
                      ? "ট্রায়ালে চার্জ নেই। নির্বাচিত প্ল্যান যাচাই করুন।"
                      : "No charge during your trial. Review your preferred plan in Subscription."}
                  </p>
                </>
              ) : planSummary.planName ? (
                <p className="font-medium">
                  {bn ? "বর্তমান প্ল্যান" : "Current plan"} ·{" "}
                  {planSummary.planName}
                </p>
              ) : (
                <p className="font-medium">
                  {bn
                    ? "কোনো প্ল্যান নির্বাচিত নেই।"
                    : "No plan selected. Check Subscription for access."}
                </p>
              )}
            </div>
          ) : (
            <p className="text-sm text-slate-500" role="status">
              {planFailed ? (
                <>
                  <span>
                    {bn
                      ? "প্ল্যানের তথ্য পাওয়া যায়নি।"
                      : "Plan details unavailable."}
                  </span>{" "}
                  <button
                    className="jump py-2"
                    onClick={() => {
                      fail(false);
                      retryPlan((n) => n + 1);
                    }}
                  >
                    {bn ? "আবার চেষ্টা করুন" : "Retry"}
                  </button>
                </>
              ) : (
                t(bn, "Loading your plan…")
              )}
            </p>
          )}
          <div className="flex flex-col gap-3 md:flex-row">
            <Button
              className="flex-1"
              onClick={() => {
                localStorage.setItem(
                  "ezpos-active-business",
                  String(businessId),
                );
                router.push("/account/subscription");
              }}
            >
              {bn ? "প্ল্যান দেখুন" : "Review subscription"}
            </Button>
            <Button
              variant="outline"
              className="flex-1"
              onClick={() => router.push("/dashboard")}
            >
              {t(bn, "Go to dashboard")}
            </Button>
            <Button
              variant="ghost"
              className="flex-1"
              onClick={() => {
                track("pos_opened");
                window.open(posUrl(businessId), "_blank", "noopener");
              }}
            >
              {t(bn, "Open POS")}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function OnboardingWizard() {
  return (
    <Suspense fallback={null}>
      <SelectedBusiness />
    </Suspense>
  );
}

function SelectedBusiness() {
  const params = useSearchParams();
  const active = useActiveBusiness();
  return (
    <OnboardingContent key={params.get("business") ?? active.businessId} />
  );
}
