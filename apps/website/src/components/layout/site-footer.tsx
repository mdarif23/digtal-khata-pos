"use client";
import Link from "next/link";
import { Brand } from "./site-header";
import { links } from "@/lib/directory";
import { Language, useBn } from "../locale";
import { useSignedIn } from "../providers/auth-provider";
export function SiteFooter({ showDownloads = false }: { showDownloads?: boolean }) {
  const bn = useBn();
  return (
    <footer className="foot">
      <div className="wrap">
        <div>
          <Brand />
          <a href="/pricing">{bn ? "মূল্য তালিকা" : "Pricing"}</a>
          {showDownloads && <a href="/download">{bn ? "ডাউনলোড" : "Downloads"}</a>}
          <AccountLinks />
          <Language />
        </div>
        {links(bn)
          .filter((g) => g.items.length > 1)
          .map(({ label, items }, i) => (
            <div key={label}>
              <b>{label}</b>
              {items.slice(0, 9).map((a) => (
                <a key={a.href} href={a.href}>
                  {a.name}
                </a>
              ))}
              {i === 3 && (
                <>
                  <a href="/terms">{bn ? "শর্তাবলি" : "Terms"}</a>
                  <a href="/privacy">{bn ? "গোপনীয়তা" : "Privacy"}</a>
                  <a href="/refund-policy">
                    {bn ? "ফেরত নীতি" : "Refund policy"}
                  </a>
                </>
              )}
            </div>
          ))}
      </div>
    </footer>
  );
}

function AccountLinks() {
  const bn = useBn();
  return useSignedIn() ? (
    <>
      <Link prefetch={false} href="/dashboard">
        {bn ? "ড্যাশবোর্ড" : "Dashboard"}
      </Link>
      <Link prefetch={false} href="/account/subscription">
        {bn ? "সাবস্ক্রিপশন" : "Manage subscription"}
      </Link>
      <Link prefetch={false} href="/account/support">
        {bn ? "সহায়তা" : "Support"}
      </Link>
    </>
  ) : (
    <>
      <Link prefetch={false} href="/sign-in">
        {bn ? "লগইন" : "Sign in"}
      </Link>
      <Link prefetch={false} href="/sign-up">
        {bn ? "অ্যাকাউন্ট খুলুন" : "Create account"}
      </Link>
    </>
  );
}
