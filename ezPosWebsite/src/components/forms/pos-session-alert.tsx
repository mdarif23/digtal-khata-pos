"use client";

import { useBn } from "../locale";
import { useSearchParams } from "next/navigation";
import { Alert } from "@/components/ui/alert";

/**
 * The POS frontend redirects here with ?pos_error=… when it cannot restore
 * the session (e.g. an expired refresh cookie). Explain that instead of
 * showing an unexplained sign-in form.
 */
export function PosSessionAlert() {
  const params = useSearchParams();
  const bn = useBn();
  if (params.get("registered") === "1")
    return (
      <Alert title={bn ? "অ্যাকাউন্ট তৈরি হয়েছে" : "Account created"}>
        {bn
          ? "প্রয়োজনে ইমেইল যাচাই করে লগইন করুন।"
          : "Verify your email if required, then sign in to finish setup."}
      </Alert>
    );
  if (params.get("reset") === "1")
    return (
      <Alert title={bn ? "পাসওয়ার্ড বদলেছে" : "Password updated"}>
        {bn ? "নতুন পাসওয়ার্ড দিয়ে লগইন করুন।" : "Sign in with your new password."}
      </Alert>
    );
  if (!params.get("pos_error")) return null;
  return (
    <Alert
      tone="warning"
      title={bn ? "POS সেশনের মেয়াদ শেষ হয়েছে" : "Your POS session has expired"}
      className="mt-4"
    >
      {bn
        ? "কাজ চালিয়ে যেতে আবার লগইন করুন।"
        : "Sign in again to continue where you left off."}
    </Alert>
  );
}
