"use client";

import { ArrowRight } from "lucide-react";
import { useBn } from "@/components/locale";
import { useAuth } from "@/components/providers/auth-provider";
import { posUrl } from "@/lib/pos-url";
import styles from "./page.module.css";

export function WebAccess() {
  const bn = useBn();
  const { status, businesses } = useAuth();
  const single = status === "authenticated" && businesses.length === 1;
  const [url, label] = single
    ? [posUrl(businesses[0].businessId), bn ? "POS খুলুন" : "Open POS"]
    : status === "authenticated"
      ? ["/dashboard", bn ? "ড্যাশবোর্ড খুলুন" : "Open dashboard"]
      : ["/sign-in", bn ? "লগইন করুন" : "Sign in to Web POS"];
  return <>
    {status !== "authenticated" && (
      <a className={styles.signup} href="/sign-up">{bn ? "অ্যাকাউন্ট খুলুন" : "Create your account"}</a>
    )}
    <a className={styles.access} href={url}>{label} <ArrowRight size={18} aria-hidden /></a>
  </>;
}
