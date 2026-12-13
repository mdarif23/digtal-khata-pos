"use client";

import { useBn } from "../locale";
import { useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { CheckCircle2, XCircle } from "lucide-react";
import { verifyEmailToken } from "@/lib/api/account";

type State =
  | { kind: "working" }
  | { kind: "verified" }
  | { kind: "failed"; message: string };

export function VerifyEmailContent() {
  const bn = useBn();
  const searchParams = useSearchParams();
  const [resultState, setState] = useState<State>({ kind: "working" });

  const valid = searchParams.get("token");
  const state: State = valid
    ? resultState
    : {
        kind: "failed",
        message: bn
          ? "ইমেইলের সম্পূর্ণ লিংক খুলুন।"
          : "This link is missing its verification token.",
      };
  useEffect(() => {
    const token = searchParams.get("token");
    if (!token) return;
    let cancelled = false;
    void (async () => {
      const result = await verifyEmailToken(token);
      if (cancelled) return;
      setState(
        result.ok
          ? { kind: "verified" }
          : {
              kind: "failed",
              message:
                result.status === 0
                  ? bn
                    ? "সংযোগ পরীক্ষা করে আবার চেষ্টা করুন।"
                    : result.message
                  : bn
                    ? "লিংকটি সঠিক নয় বা মেয়াদ শেষ হয়েছে। অ্যাকাউন্ট থেকে নতুন লিংক নিন।"
                    : "This verification link is invalid or has expired. Request a new one from your account page.",
            },
      );
    })();
    return () => {
      cancelled = true;
    };
  }, [searchParams, bn]);

  if (state.kind === "working") {
    return (
      <p className="text-sm text-slate-500" role="status">
        {bn ? "লিংক যাচাই হচ্ছে…" : "Checking your verification link…"}
      </p>
    );
  }

  if (state.kind === "verified") {
    return (
      <div className="flex flex-col items-center py-4 text-center">
        <CheckCircle2 className="size-10 text-green-600" aria-hidden="true" />
        <h1 className="mt-3 text-lg font-semibold text-slate-900">
          {bn ? "ইমেইল যাচাই হয়েছে" : "Email verified"}
        </h1>
        <p className="mt-2 text-sm text-slate-600">
          {bn ? "ইমেইল নিশ্চিত হয়েছে।" : "Your email address is confirmed."}
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-col items-center py-4 text-center">
      <XCircle className="size-10 text-red-500" aria-hidden="true" />
      <h1 className="mt-3 text-lg font-semibold text-slate-900">
        {bn ? "যাচাই হয়নি" : "Verification failed"}
      </h1>
      <p className="mt-2 text-sm text-slate-600">{state.message}</p>
    </div>
  );
}
