"use client";
import { track } from "@/lib/events";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState, useRef, useEffect } from "react";
import { ScanBarcode, Menu, X, ChevronDown } from "lucide-react";
import { Language, useBn } from "../locale";
import { useAuth, useSignedIn } from "../providers/auth-provider";
import { posUrl } from "@/lib/pos-url";
import { links } from "@/lib/directory";

export function Brand() {
  return (
    <Link prefetch={false} href="/" className="brand">
      <ScanBarcode size={36} aria-hidden />
      ezPos
    </Link>
  );
}
export function Actions() {
  const bn = useBn();
  const signed = useSignedIn();
  if (signed) return <SignedInActions />;
  return (
    <>
      <Link prefetch={false} href="/sign-in">
        {bn ? "লগইন" : "Sign in"}
      </Link>
      <Link prefetch={false} href="/sign-up" className="action">
        {bn ? "শুরু করুন" : "Get started"}
      </Link>
    </>
  );
}

function SignedInActions() {
  const bn = useBn();
  const { onSignedOut, businesses } = useAuth();
  return (
    <>
      <Link prefetch={false} href="/account">
        {bn ? "অ্যাকাউন্ট" : "Account"}
      </Link>
      <Link prefetch={false} href="/dashboard">
        {bn ? "ড্যাশবোর্ড" : "Dashboard"}
      </Link>
      {businesses.length === 1 && (
        <a
          className="action"
          href={posUrl(businesses[0].businessId)}
          onClick={() => track("pos_opened")}
        >
          {bn ? "POS খুলুন" : "Open POS"}
        </a>
      )}
      <button onClick={onSignedOut}>{bn ? "লগআউট" : "Sign out"}</button>
    </>
  );
}

export function SiteHeader() {
  const bn = useBn(),
    path = usePathname(),
    [mobile, setMobile] = useState(false),
    [active, setActive] = useState(-1),
    bar = useRef<HTMLElement>(null),
    toggle = useRef<HTMLButtonElement>(null);
  function close() {
    setMobile(false);
    setActive(-1);
  }
  useEffect(() => {
    function outside(e: Event) {
      if (!bar.current?.contains(e.target as Node)) close();
    }
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, []);
  return (
    <header
      ref={bar}
      className="sticky top-0 z-40 bg-white border-b border-slate-200"
      onBlur={(e) => {
        if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget))
          close();
      }}
      onClick={(e) => {
        if ((e.target as Element).closest("a")) close();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          if (active !== -1) {
            bar.current
              ?.querySelector<HTMLButtonElement>("#group" + active)
              ?.focus();
            setActive(-1);
          } else if (mobile) {
            close();
            toggle.current?.focus();
          }
        }
      }}
    >
      <div className="bar wrap">
        <Brand />
        <button
          ref={toggle}
          className="toggle order-last"
          aria-label={bn ? "মেনু" : "Menu"}
          aria-controls="main-nav"
          aria-expanded={mobile}
          onClick={() => {
            setActive(-1);
            toggle.current?.focus();
            setMobile(!mobile);
          }}
        >
          {mobile ? <X /> : <Menu />}
        </button>
        <nav
          id="main-nav"
          aria-label={bn ? "প্রধান" : "Main"}
          className={mobile ? "open" : ""}
        >
          {links(bn).map(({ label, items }, i) =>
            items.length === 1 ? (
              <Link
                prefetch={false}
                key={label}
                aria-current={path === items[0].href ? "page" : undefined}
                href={items[0].href}
              >
                {label}
              </Link>
            ) : (
              <div
                key={label}
                onBlur={(e) => {
                  if (
                    e.relatedTarget &&
                    !e.currentTarget.contains(e.relatedTarget)
                  )
                    setActive(-1);
                }}
              >
                <button
                  id={"group" + i}
                  aria-expanded={active === i}
                  className={
                    items.some((a) => a.href === path) ? "text-indigo-700" : ""
                  }
                  onClick={(e) => {
                    e.currentTarget.focus();
                    setActive(active === i ? -1 : i);
                  }}
                >
                  {label}
                  <ChevronDown size={15} />
                </button>
                {active === i && (
                  <div
                    className="pop"
                    style={i > 2 ? { right: 0, left: "auto" } : {}}
                  >
                    {items.map((a) => (
                      <Link
                        prefetch={false}
                        aria-current={a.href === path ? "page" : undefined}
                        key={a.href}
                        href={a.href}
                      >
                        {a.name}
                      </Link>
                    ))}
                  </div>
                )}
              </div>
            ),
          )}
          <span className="flex flex-wrap gap-4 items-center mt-4 min-[601px]:hidden">
            <Actions />
          </span>
        </nav>
        <div className="row">
          <Language />
          <span className="hidden min-[601px]:flex items-center gap-4">
            <Actions />
          </span>
        </div>
      </div>
    </header>
  );
}
