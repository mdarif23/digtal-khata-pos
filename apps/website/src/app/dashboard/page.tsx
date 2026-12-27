"use client";
import { VerificationNotice } from "@/components/forms/verification-notice";
import { track } from "@/lib/events";

import { Suspense, useEffect, useState } from "react";
import { useBn } from "@/components/locale";
import { label } from "@/lib/labels";
import { Intent } from "@/components/pricing/intent";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { ExternalLink, Plus, Store, LogOut, Trash2 } from "lucide-react";
import { Container } from "@/components/ui/container";
import { Alert } from "@/components/ui/alert";
import { Button, ButtonLink } from "@/components/ui/button";
import { TextField } from "@/components/forms/text-field";
import { useAuth } from "@/components/providers/auth-provider";
import { createBusiness } from "@/lib/api/auth";
import { deleteBusiness } from "@/lib/api/account";
import type { BusinessMode } from "@/lib/api/account";

import { posUrl } from "@/lib/pos-url";

const OPERATING_MODES: { value: BusinessMode; label: string }[] = [
  { value: "physical_only", label: "Physical shop" },
  { value: "online_only", label: "Online only" },
  { value: "omnichannel", label: "Physical + online" },
];

function subscriptionLabel(
  status: string,
  trial: boolean,
  accessMode: "full" | "read_only",
  bn: boolean,
): string {
  if (status === "past_due" && accessMode === "full")
    return bn ? "বিল বাকি, গ্রেস পিরিয়ড চলছে" : "Payment due — access during grace period";
  if (status === "suspended") return bn ? "স্থগিত, শুধু দেখতে পারবেন" : "Suspended — read-only";
  if (trial && status === "trialing")
    return bn ? "ফ্রি ট্রায়াল চলছে, পূর্ণ সুবিধা" : "Free trial — full access";
  if (trial && status === "expired")
    return bn ? "ট্রায়াল শেষ, শুধু দেখতে পারবেন" : "Trial ended — read-only";
  if (status === "active") return bn ? "সাবস্ক্রিপশন চালু" : "Active subscription";
  if (status === "past_due")
    return bn ? "বিল বাকি, শুধু দেখতে পারবেন" : "Payment due — read-only";
  if (status === "canceled" || status === "expired")
    return bn
      ? "সাবস্ক্রিপশন শেষ, শুধু দেখতে পারবেন"
      : "Subscription ended — read-only";
  return bn ? "প্ল্যান নেই, শুধু দেখতে পারবেন" : "No plan yet — read-only";
}

function DashboardContent() {
  const bn = useBn();
  const router = useRouter();
  const searchParams = useSearchParams();
  const { status, user, businesses, refresh, onSignedOut } = useAuth();
  useEffect(() => {
    if (status !== "authenticated") return;
    // Trial grants and payment confirmations may come from another browser.
    const update = () => { if (!document.hidden) void refresh(); };
    const timer = setInterval(update, 60_000);
    return () => clearInterval(timer);
  }, [status, refresh]);
  const [businessName, setBusinessName] = useState(
    () =>
      searchParams.get("create") ??
      (typeof window === "undefined"
        ? null
        : sessionStorage.getItem("ez-new-business")) ??
      "",
  );
  const [businessMode, setBusinessMode] = useState<BusinessMode>(() => {
    const mode =
      searchParams.get("mode") ??
      (typeof window === "undefined"
        ? null
        : sessionStorage.getItem("ez-mode"));
    return mode === "online_only" ||
      mode === "omnichannel" ||
      mode === "physical_only"
      ? mode
      : "physical_only";
  });
  const [creating, setCreating] = useState(false);
  const [createMessage, setCreateMessage] = useState<string | null>(null);
  const [createError, setCreateError] = useState(false);
  // Delete confirmations are per-business: the id awaiting confirmation.
  const [deleteTarget, setDeleteTarget] = useState<number | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteMessage, setDeleteMessage] = useState<{
    text: string;
    ok: boolean;
  } | null>(null);

  // Anonymous visitors never see dashboard content.
  useEffect(() => {
    if (status === "anonymous") router.replace("/sign-in");
  }, [status, router]);

  if (status !== "authenticated" || !user) {
    return (
      <section className="py-24">
        <Container>
          <p className="text-center text-sm text-slate-500" role="status">
            {status === "loading"
              ? bn
                ? "ড্যাশবোর্ড লোড হচ্ছে…"
                : "Loading your workspace…"
              : bn
                ? "অন্য পৃষ্ঠায় নিয়ে যাওয়া হচ্ছে…"
                : "Redirecting…"}
          </p>
        </Container>
      </section>
    );
  }

  const onCreate = async () => {
    if (businessName.trim().length < 2) {
      setCreateMessage(
        bn ? "আগে ব্যবসার নাম দিন।" : "Enter your business name first.",
      );
      setCreateError(true);
      return;
    }
    setCreating(true);
    setCreateMessage(null);
    const result = await createBusiness({
      name: businessName.trim(),
      mode: businessMode,
    });
    if (result.ok && result.businessId) {
      sessionStorage.removeItem("ez-new-business");
      track("business_created");
      if (result.trialStarted) track("trial_started");
      await refresh();
      // Straight into the setup wizard — steps are skippable.
      localStorage.setItem("ezpos-active-business", String(result.businessId));
      setCreating(false);
      setBusinessName("");
      setBusinessMode("physical_only");
      router.push(`/onboarding?business=${result.businessId}`);
      return;
    }
    setCreating(false);
    setCreateMessage(result.message);
    setCreateError(!result.ok);
  };

  const onDelete = async (businessId: number) => {
    setDeleting(true);
    setDeleteMessage(null);
    const result = await deleteBusiness(businessId);
    setDeleting(false);
    setDeleteTarget(null);
    setDeleteMessage({ text: result.message, ok: result.ok });
    if (result.ok) await refresh();
  };

  return (
    <section className="py-16 sm:py-24">
      <Container>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className="text-3xl font-semibold tracking-tight text-slate-900">
              {bn ? "স্বাগতম," : "Welcome,"} {user.fullName}
            </h1>
            <p className="mt-2 text-sm text-slate-600">
              {bn ? "ইমেইল" : "Signed in as"} {user.email}
            </p>
            {!user.emailVerified ? (
              <div className="mt-3">
                <VerificationNotice />
              </div>
            ) : null}
          </div>
          <Button
            variant="outline"
            onClick={() => {
              onSignedOut();
              router.push("/");
            }}
          >
            <LogOut className="size-4" aria-hidden="true" />
            {bn ? "লগআউট" : "Sign out"}
          </Button>
        </div>

        <Intent />
        <div className="mt-10 grid gap-8 lg:grid-cols-[1fr_360px]">
          {/* Businesses */}
          <div>
            <h2 className="text-lg font-semibold text-slate-900">
              {bn ? "আপনার ব্যবসা" : "Your businesses"}
            </h2>
            {businesses.length === 0 ? (
              <p className="mt-4 rounded-xl border border-dashed border-slate-300 p-8 text-center text-sm text-slate-500">
                {bn
                  ? "প্রথম ব্যবসা তৈরি করুন।"
                  : "No businesses yet — create your first one to start using ezPos."}
              </p>
            ) : (
              <ul className="mt-4 space-y-4">
                {businesses.map((business) => (
                  <li
                    key={business.businessId}
                    className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div>
                        <p className="flex items-center gap-2 font-semibold text-slate-900">
                          <Store
                            className="size-4 text-indigo-600"
                            aria-hidden="true"
                          />
                          {business.businessName}
                        </p>
                        <p className="mt-1 text-xs text-slate-500">
                          {business.roleName} ·{" "}
                          {label(
                            bn,
                            OPERATING_MODES.find(
                              (option) => option.value === business.mode,
                            )?.label ?? "Physical shop",
                          )}{" "}
                          ·{" "}
                          {subscriptionLabel(
                            business.subscription.status,
                            business.subscription.trial,
                            business.subscription.accessMode,
                            bn,
                          )}
                          {business.subscription.currentPeriodEnd
                            ? bn
                              ? ` · ${new Date(business.subscription.currentPeriodEnd).toLocaleDateString("bn-BD")} পর্যন্ত`
                              : ` · until ${new Date(
                                  business.subscription.currentPeriodEnd,
                                ).toLocaleDateString("en-GB", { timeZone: "Asia/Dhaka" })}`
                            : ""}
                        </p>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <ButtonLink
                          href={`/onboarding?business=${business.businessId}`}
                          variant="outline"
                          size="sm"
                        >
                          {bn ? "সেটিংস" : "Settings"}
                        </ButtonLink>
                        <ButtonLink
                          size="sm"
                          href="/account/subscription"
                          onClick={() =>
                            localStorage.setItem(
                              "ezpos-active-business",
                              String(business.businessId),
                            )
                          }
                        >
                          {bn ? "সাবস্ক্রিপশন" : "Subscription"}
                        </ButtonLink>
                        <ButtonLink
                          onClick={() => track("pos_opened")}
                          href={posUrl(business.businessId)}
                          target="_blank"
                          size="sm"
                        >
                          <ExternalLink className="size-4" aria-hidden="true" />
                          {bn ? "POS খুলুন" : "Open POS"}
                        </ButtonLink>
                        {business.roleSlug === "owner" ? (
                          deleteTarget === business.businessId ? (
                            <span className="flex flex-wrap items-center gap-1 rounded-lg border border-red-200 bg-red-50 px-2 py-1">
                              <span className="text-xs font-medium text-red-800">
                                {bn
                                  ? "এই ব্যবসা মুছে ফেলবেন?"
                                  : "Delete this business?"}
                              </span>
                              <Button
                                variant="ghost"
                                size="sm"
                                disabled={deleting}
                                onClick={() =>
                                  void onDelete(business.businessId)
                                }
                              >
                                {deleting
                                  ? bn
                                    ? "মুছে ফেলা হচ্ছে…"
                                    : "Deleting…"
                                  : bn
                                    ? "হ্যাঁ, মুছে ফেলুন"
                                    : "Yes, delete"}
                              </Button>
                              <Button
                                variant="ghost"
                                size="sm"
                                disabled={deleting}
                                onClick={() => setDeleteTarget(null)}
                              >
                                {bn ? "বাতিল" : "Cancel"}
                              </Button>
                            </span>
                          ) : (
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => {
                                setDeleteMessage(null);
                                setDeleteTarget(business.businessId);
                              }}
                            >
                              <Trash2
                                className="size-4 text-red-600"
                                aria-hidden="true"
                              />
                              {bn ? "মুছে ফেলুন" : "Delete"}
                            </Button>
                          )
                        ) : null}
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            )}

            {businesses.some(
              (b) => b.subscription.accessMode === "read_only",
            ) ? (
              <div className="mt-6">
                <Alert
                  title="Read-only access"
                  className="border-amber-200 bg-amber-50 text-amber-900"
                >
                  {bn
                    ? "ব্যবসার সাবস্ক্রিপশন থেকে প্ল্যান দেখুন।"
                    : "Choose Subscription beside your business to review available plans and billing."}
                </Alert>
              </div>
            ) : null}

            {deleteMessage ? (
              <div className="mt-6">
                <Alert
                  tone={deleteMessage.ok ? "info" : "warning"}
                  title={
                    deleteMessage.ok
                      ? bn
                        ? "ব্যবসা মুছে ফেলা হয়েছে"
                        : "Business deleted"
                      : bn
                        ? "মুছে ফেলা যায়নি"
                        : "Delete failed"
                  }
                >
                  {deleteMessage.text}
                </Alert>
              </div>
            ) : null}
          </div>

          {/* Create business */}
          <div className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
            <h2 className="flex items-center gap-2 text-lg font-semibold text-slate-900">
              <Plus className="size-4 text-indigo-600" aria-hidden="true" />
              {bn ? "ব্যবসা তৈরি করুন" : "Create a business"}
            </h2>
            <p className="mt-2 text-sm text-slate-600">
              {bn
                ? "ব্যবসা তৈরির পর প্ল্যান ও প্রবেশাধিকার যাচাই করুন।"
                : "You’ll be the owner. Check access after creating the business."}
            </p>
            <div className="mt-4 space-y-4">
              <TextField
                id="dashboard-business-name"
                label="Business name"
                placeholder={bn ? "আরিফ জেনারেল স্টোর" : "Arif General Store"}
                value={businessName}
                onChange={(event) => setBusinessName(event.target.value)}
              />
              <fieldset>
                <legend className="text-sm font-medium text-slate-700">
                  {label(bn, "How will you sell?")}
                </legend>
                <div className="mt-2 grid sm:grid-cols-3 gap-2">
                  {OPERATING_MODES.map((option) => (
                    <button
                      key={option.value}
                      type="button"
                      onClick={() => setBusinessMode(option.value)}
                      className={
                        businessMode === option.value
                          ? "rounded-lg border-2 border-indigo-600 bg-indigo-50 px-2 py-1.5 text-xs font-medium text-indigo-900"
                          : "rounded-lg border border-slate-300 px-2 py-1.5 text-xs font-medium text-slate-600 hover:border-slate-400"
                      }
                    >
                      {label(bn, option.label)}
                    </button>
                  ))}
                </div>
                <p className="mt-1.5 text-xs text-slate-500">
                  {bn
                    ? "পরে বিক্রয় মাধ্যম বদলানো যাবে।"
                    : "You can change channels in Business Operations."}
                </p>
              </fieldset>
              <Button
                className="w-full"
                onClick={onCreate}
                disabled={creating || businessName.trim().length < 2}
              >
                {bn
                  ? creating
                    ? "তৈরি হচ্ছে…"
                    : "ব্যবসা তৈরি করুন"
                  : creating
                    ? "Creating…"
                    : "Create business"}
              </Button>
              {createMessage ? (
                <p
                  role="status"
                  className={
                    createError
                      ? "text-sm font-medium text-red-600"
                      : "text-sm text-green-700"
                  }
                >
                  {createMessage}
                </p>
              ) : null}
              <p className="text-xs leading-5 text-slate-500">
                {bn ? "ezPos-এ নতুন?" : "New to ezPos?"}{" "}
                <Link
                  href="/features"
                  className="font-medium text-indigo-700 hover:underline"
                >
                  {bn ? "POS-এর সুবিধা দেখুন" : "See what the POS can do"}
                </Link>
                .
              </p>
            </div>
          </div>
        </div>
      </Container>
    </section>
  );
}

export default function DashboardPage() {
  const bn = useBn();
  return (
    <Suspense
      fallback={
        <section className="py-24">
          <Container>
            <p className="text-center text-sm text-slate-500" role="status">
              {bn ? "ড্যাশবোর্ড লোড হচ্ছে…" : "Loading your workspace…"}
            </p>
          </Container>
        </section>
      }
    >
      <DashboardContent />
    </Suspense>
  );
}
