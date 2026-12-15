"use client";

import { useState } from "react";
import {
  BookOpen,
  CheckSquare,
  Code2,
  ShoppingBag,
  Webhook,
  Search,
  ArrowUpRight,
} from "lucide-react";
import edition from "../../../public/documentation/manifest.json";
import { PdfLink, CopyGuide } from "@/components/document-link";

const icons = [BookOpen, Code2, Webhook, ShoppingBag, CheckSquare];
const [complete, ...guides] = edition.guides;
const action =
  "inline-flex min-h-11 items-center justify-center gap-2 rounded-lg px-3 text-sm font-semibold focus-visible:outline-offset-4";
const primary = action + " bg-indigo-700 text-white hover:bg-indigo-800";
const minor = action + " text-indigo-800 hover:bg-indigo-50";
const pdf = (file: string) => "/documentation/" + edition.version + "/" + file;
const size = (bytes: number) =>
  bytes < 1000000 ? Math.ceil(bytes / 1000) + " KB" : (bytes / 1000000).toFixed(1) + " MB";
const updated = new Date(edition.date + "T00:00:00Z").toLocaleDateString("en-GB", {
  dateStyle: "medium",
  timeZone: "UTC",
});

export function Library() {
  const [query, setQuery] = useState("");
  const term = query.trim().toLowerCase();
  const matches = term
    ? edition.index.filter((t) =>
        (t.title + " " + t.terms + " " + t.group).toLowerCase().includes(term),
      )
    : [];
  return (
    <>
      <div className="relative isolate mt-7 overflow-hidden rounded-3xl bg-[#111c40] p-6 text-white sm:p-9">
        <svg
          viewBox="0 0 210 270"
          aria-hidden="true"
          className="absolute right-6 top-5 -z-10 hidden w-48 rotate-12 md:block"
        >
          <rect x="36" y="22" width="162" height="229" rx="8" fill="#9d98ff" />
          <rect x="30" y="16" width="162" height="229" rx="8" fill="#e9eaff" />
          <rect x="24" y="10" width="162" height="229" rx="8" fill="#4939ce" />
          <g fill="white" fontWeight="700">
            <text x="39" y="37" fontSize="13">
              ezPos
            </text>
            <text x="39" y="162" fontSize="18">
              Developer
            </text>
            <text x="39" y="184" fontSize="18">
              guide
            </text>
          </g>
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <g key={i} transform={`translate(${39 + i * 22} ${103 - i * 6})`}>
              <rect width="20" height="20" rx="4" fill={i === 0 ? "#82EFCC" : "#aaa4ff"} />
              <rect x="4" y="9" width="12" height="2" rx="1" fill="#111c40" />
            </g>
          ))}
          <text x="39" y="218" fill="white" fontSize="8">
            ENGLISH / {edition.version}
          </text>
        </svg>
        <div className="md:max-w-[69%]">
          <p className="text-xs font-bold tracking-widest text-emerald-200">
            ENGLISH EDITION &nbsp; / &nbsp; {edition.version}
          </p>
          <h2 className="mt-3 text-2xl font-semibold tracking-tight sm:text-3xl">
            {complete.title}
          </h2>
          <p className="mt-2 text-sm leading-6 text-indigo-100">{complete.description}</p>
          <div className="mt-5 flex flex-wrap items-center gap-1">
            <PdfLink
              slug={complete.slug}
              className={action + " bg-white text-indigo-950 hover:bg-indigo-50"}
              label="Download complete PDF"
            />
            <a
              className={action + " hover:bg-white/10"}
              href={pdf(complete.file)}
              target="_blank"
              rel="noopener"
            >
              Preview <ArrowUpRight size={15} aria-hidden="true" />
            </a>
          </div>
          <p className="mt-4 text-xs leading-5 text-indigo-100">
            {complete.pages} pages · {size(complete.bytes)} · Updated {updated}
          </p>
        </div>
      </div>
      <section id="library" aria-labelledby="library-heading" className="mt-8 scroll-mt-24">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="library-heading" className="text-xl font-semibold text-slate-950">
            Documentation library
          </h2>
          <div className="flex flex-wrap items-center text-indigo-800">
            <CopyGuide className={minor} />
          </div>
        </div>
        <label className="mt-3 flex min-h-12 items-center gap-3 rounded-xl border border-slate-300 bg-white px-4 focus-within:ring-2 focus-within:ring-indigo-600">
          <Search aria-hidden="true" size={18} className="shrink-0 text-slate-500" />
          <input
            type="search"
            aria-label="Find a chapter in the complete PDF"
            placeholder="Find a chapter, endpoint or event"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="w-full min-w-0 text-base text-slate-900 outline-none placeholder:text-slate-500"
          />
        </label>
        <div role="status" className="text-sm text-slate-600">
          {term && (
            <p className="pt-3">
              {matches.length
                ? matches.length + " matching chapters in the complete PDF"
                : "No matching chapter. Try inventory, order.paid or 409."}
            </p>
          )}
        </div>
        {term && (
          <ul className="max-h-72 divide-y divide-slate-100 overflow-auto">
            {matches.map((t) => (
              <li key={t.page}>
                <a
                  href={pdf(complete.file) + "#page=" + t.page}
                  target="_blank"
                  rel="noopener"
                  className="flex items-center justify-between gap-2 py-3 text-sm text-indigo-800 hover:underline"
                >
                  <span>{t.title}</span>
                  <span className="shrink-0 text-xs text-slate-600">Page {t.page} ↗</span>
                </a>
              </li>
            ))}
          </ul>
        )}
        <p className="mt-3 text-xs leading-5 text-slate-600">
          English · Storefront API v2 with v1 compatibility · {edition.operations} operations ·{" "}
          {edition.events} webhook events
        </p>
        <ul className="mt-4 divide-y divide-slate-200">
          {guides.map((guide, i) => {
            const Icon = icons[i] ?? BookOpen;
            return (
              <li
                key={guide.slug}
                className="flex flex-wrap items-center gap-3 py-5 sm:flex-nowrap"
              >
                <div className="flex items-start gap-3 sm:flex-1">
                  <span className="rounded-xl bg-indigo-50 p-2.5 text-indigo-700">
                    <Icon size={19} aria-hidden="true" />
                  </span>
                  <div>
                    <h3 className="font-semibold text-slate-950">{guide.title}</h3>
                    <p className="mt-1 text-sm leading-5 text-slate-600">{guide.description}</p>
                    <p className="mt-2 text-xs font-medium text-slate-600">
                      {guide.pages} pages · {size(guide.bytes)} · PDF
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  <a
                    className={minor}
                    href={pdf(guide.file)}
                    target="_blank"
                    rel="noopener"
                    aria-label={"Preview " + guide.title}
                  >
                    Preview
                  </a>
                  <PdfLink slug={guide.slug} className={primary} label="Download" />
                </div>
              </li>
            );
          })}
        </ul>
        <details className="mt-3 rounded-xl border border-slate-200 p-4 text-sm">
          <summary className="cursor-pointer font-semibold">
            Release history and previous editions
          </summary>
          {edition.history.map((item) => (
            <div key={item.version} className="mt-4">
              <p className="font-medium">
                Edition {item.version} · {item.date}
              </p>
              <p className="my-2 text-slate-600">{item.changes.join(" ")}</p>
              <a
                className="text-indigo-800 underline"
                href={`/documentation/${item.version}/ezpos-complete-guide.pdf`}
              >
                Complete guide {item.version}
              </a>
              <a
                className="ml-4 text-indigo-800 underline"
                href={`/documentation/${item.version}/manifest.json`}
              >
                Files and checksums
              </a>
            </div>
          ))}
        </details>
      </section>
      <nav
        aria-label="Developer resources"
        className="mt-8 flex flex-wrap gap-x-5 gap-y-3 text-sm font-semibold text-indigo-800"
      >
        <h2 className="basis-full text-lg text-slate-950">Developer resources</h2>
        {[
          ["OpenAPI", "/storefront.openapi.json"],
          ["Postman", "/ezpos-sandbox.postman_collection.json"],
          ["Next.js starter", "/nextjs-storefront.zip"],
          ["PHP starter", "/php-storefront.zip"],
          ["Node.js client", "/ezpos-storefront.mjs"],
          ["Webhook receivers", "/developers/webhooks#examples"],
        ].map(([name, url]) => (
          <a key={name} className="hover:underline" href={url} download={!url.includes("#")}>
            {name}
          </a>
        ))}
      </nav>
    </>
  );
}
