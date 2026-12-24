import { language } from "@/lib/language";
import { Intent } from "@/components/pricing/intent";
import { Suspense } from "react";
import type { Metadata } from "next";
import Link from "next/link";
import { Container } from "@/components/ui/container";
import { VerifyEmailContent } from "@/components/forms/verify-email-content";

export const metadata: Metadata = {
  title: "Verify email",
  description: "Confirm your ezPos email address.",
  robots: { index: false },
};

export default async function VerifyEmailPage() {
  const bn = await language();
  return (
    <section className="mist py-10 sm:py-16">
      <Container className="max-w-md">
        <Intent />
        <div className="rounded-2xl border border-slate-200 bg-white p-5 sm:p-8 shadow-sm">
          <Suspense
            fallback={
              <p className="text-sm text-slate-500" role="status">
                Checking your verification link…
              </p>
            }
          >
            <VerifyEmailContent />
          </Suspense>
        </div>
        <p className="mt-6 text-center text-sm text-slate-600">
          <Link
            href="/sign-in"
            className="font-medium text-indigo-700 hover:underline"
          >
            {bn ? "লগইনে ফিরুন" : "Back to sign in"}
          </Link>
        </p>
      </Container>
    </section>
  );
}
