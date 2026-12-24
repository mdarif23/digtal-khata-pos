"use client";
import { useState } from "react";
import { resendVerificationEmail } from "@/lib/api/account";
import { Alert } from "../ui/alert";
import { useBn } from "../locale";

export function VerificationNotice() {
  const bn = useBn();
  const [state, set] = useState<
    | "idle"
    | "pending"
    | "sent"
    | "verified"
    | "unavailable"
    | "limited"
    | "error"
  >("idle");
  async function send() {
    set("pending");
    try {
      const result = await resendVerificationEmail();
      if (!result.ok || !result.data?.success)
        set(result.status === 429 ? "limited" : "error");
      else if (result.data.delivery === "accepted") set("sent");
      else if (result.data.delivery === "verified") set("verified");
      else set("unavailable");
    } catch {
      set("error");
    }
  }
  const messages = {
    verified: bn ? "ইমেইল যাচাই করা হয়েছে।" : "Your email is already verified.",
    unavailable: bn
      ? "ইমেইল পাঠানোর সেবা এখন চালু নেই। পরে আবার চেষ্টা করুন।"
      : "Email delivery is unavailable. Please try again later.",
    idle: bn
      ? "অ্যাকাউন্টের নিরাপত্তার জন্য ইমেইল যাচাই করুন।"
      : "Verify your email to secure your account.",
    pending: bn ? "পাঠানো হচ্ছে…" : "Sending…",
    limited: bn
      ? "এক মিনিট অপেক্ষা করে আবার চেষ্টা করুন।"
      : "Wait a minute before trying again.",
    error: bn
      ? "ইমেইল পাঠানো যায়নি। আবার চেষ্টা করুন।"
      : "Could not send the email. Please try again.",
    sent: bn
      ? "যাচাইয়ের ইমেইল পাঠানোর অনুরোধ গ্রহণ করা হয়েছে। ইনবক্স দেখুন।"
      : "Verification email accepted for delivery. Check your inbox.",
  };
  if (state === "verified") return <p role="status">{messages.verified}</p>;
  return (
    <Alert
      tone={state === "sent" ? "info" : "warning"}
      title={bn ? "ইমেইল যাচাই" : "Email verification"}
    >
      <span role="status">{messages[state]}</span>{" "}
      {state !== "sent" && (
        <button
          type="button"
          disabled={state === "pending"}
          className="min-h-11 font-semibold underline underline-offset-2"
          onClick={send}
        >
          {bn ? "যাচাইয়ের ইমেইল পাঠান" : "Send verification email"}
        </button>
      )}
    </Alert>
  );
}
