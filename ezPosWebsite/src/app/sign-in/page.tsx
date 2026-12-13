import { language } from "@/lib/language";
import { Intent } from "@/components/pricing/intent";
import { Suspense } from "react";
import type { Metadata } from "next";
import Link from "next/link";
import { Container } from "@/components/ui/container";
import { SignInForm } from "@/components/forms/sign-in-form";
import { PosSessionAlert } from "@/components/forms/pos-session-alert";

export const metadata: Metadata = {
  title: "Sign in",
  description: "Sign in to your ezPos account.",
  robots: { index: false },
};

export default async function SignInPage() {
  const bn = await language();
  return (
    <section className="mist py-10 sm:py-16">
      <Container className="max-w-md">
        <Intent />
        <div className="rounded-2xl border border-slate-200 bg-white p-5 sm:p-8 shadow-sm">
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
            {bn ? "আবার স্বাগতম" : "Welcome back"}
          </h1>
          <p className="mt-2 text-sm text-slate-600">
            {bn
              ? "ব্যবসার হিসাব দেখতে লগইন করুন।"
              : "Sign in to open your ezPos workspace."}
          </p>

          <Suspense fallback={null}>
            <PosSessionAlert />
          </Suspense>

          <div className="mt-6">
            <SignInForm />
          </div>
        </div>

        <p className="mt-6 text-center text-sm text-slate-600">
          {bn ? "নতুন ব্যবহারকারী?" : "New to ezPos?"}{" "}
          <Link
            href="/sign-up"
            className="font-medium text-indigo-700 hover:underline"
          >
            {bn ? "অ্যাকাউন্ট খুলুন" : "Create an account"}
          </Link>
        </p>
        <p className="mt-2 text-center text-sm">
          <Link
            href="/forgot-password"
            className="font-medium text-slate-500 hover:text-indigo-700 hover:underline"
          >
            {bn ? "পাসওয়ার্ড ভুলেছেন?" : "Forgot your password?"}
          </Link>
        </p>
      </Container>
    </section>
  );
}
