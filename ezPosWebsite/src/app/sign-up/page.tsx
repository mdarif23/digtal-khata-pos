import { Suspense } from "react";
import { language } from "@/lib/language";
import { Intent } from "@/components/pricing/intent";
import type { Metadata } from "next";
import Link from "next/link";
import { Container } from "@/components/ui/container";
import { getSubscriptionPlans } from "@/lib/api/subscription-plans";
import { catalog, trialLabel } from "@/lib/catalog";
import { SignUpForm } from "@/components/forms/sign-up-form";

export const metadata: Metadata = {
  title: "Create your account",
  description: "Create your ezPos account and set up your business workspace.",
  robots: { index: false },
};

export default function SignUpPage() {
  return (
    <Suspense fallback={<div className="min-h-24 animate-pulse bg-slate-50" aria-busy="true" />}>
      <SignUpPageContent />
    </Suspense>
  );
}

async function SignUpPageContent() {
  const bn = await language(),
    r = await getSubscriptionPlans(),
    days = r.status === "ok" ? catalog(r.plans).trial?.signupTrialDays : null;
  return (
    <section className="mist py-10 sm:py-16">
      <Container className="max-w-2xl">
        <Intent />
        <div className="rounded-2xl border border-slate-200 bg-white p-5 sm:p-8 shadow-sm">
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
            {bn ? "অ্যাকাউন্ট খুলুন" : "Create your account"}
          </h1>
          <p className="mt-2 text-sm text-slate-600">
            {bn
              ? "নিবন্ধনের পর ব্যবসার তথ্য নিশ্চিত করুন।"
              : "Confirm your shop details after registration."}
          </p>

          <div className="mt-6">
            <div className="bg-indigo-50 p-4 rounded-xl mb-6 text-sm">
              {days && <b>{trialLabel(days, bn)} · </b>}
              {bn
                ? "কার্ড লাগবে না। ব্যবসা তৈরির পর ট্রায়ালের অবস্থা দেখুন।"
                : "No card required. Check trial eligibility and expiry after creating your business."}
            </div>
            <SignUpForm />
          </div>
        </div>

        <p className="mt-6 text-center text-sm text-slate-600">
          {bn ? "আগেই অ্যাকাউন্ট খুলেছেন?" : "Already have an account?"}{" "}
          <Link
            href="/sign-in"
            className="font-medium text-indigo-700 hover:underline"
          >
            {bn ? "লগইন করুন" : "Sign in"}
          </Link>
        </p>
      </Container>
    </section>
  );
}
