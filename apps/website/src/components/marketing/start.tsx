"use client";
import Link from "next/link";
import { ArrowRight, CirclePlay } from "lucide-react";
import { useBn } from "../locale";
import { useSignedIn } from "../providers/auth-provider";
import { trialLabel } from "@/lib/catalog";
export function Start({
  days,
  demo = true,
}: {
  days?: number | null;
  demo?: boolean;
}) {
  const bn = useBn(),
    signed = useSignedIn();
  return (
    <div className="row">
      <Link
        prefetch={false}
        className="action"
        href={signed ? "/dashboard" : "/sign-up"}
      >
        {signed ? (bn ? "ড্যাশবোর্ড" : "Dashboard") : trialLabel(days, bn)}{" "}
        <ArrowRight size={17} />
      </Link>
      <Link
        prefetch={false}
        className="action light"
        href={demo ? "/demo" : "/contact-sales"}
      >
        {demo && <CirclePlay size={18} />}
        {demo
          ? bn
            ? "ডেমো দেখুন"
            : "Explore demo"
          : bn
            ? "যোগাযোগ করুন"
            : "Contact sales"}
      </Link>
    </div>
  );
}
