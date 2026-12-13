import { Suspense } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { features, industries } from "@/lib/workflows";
import { modules, shops } from "@/lib/directory";
import { scenes } from "@/lib/scenes";
import { catalog, displayPlans } from "@/lib/catalog";
import { getSubscriptionPlans } from "@/lib/api/subscription-plans";
import { language } from "@/lib/language";
import { PricingPlans } from "../pricing/pricing-plans";
import { Scene } from "./tour";
import { Start } from "./start";

export function Closing(props: { demo?: boolean }) {
  return (
    <Suspense fallback={<div className="min-h-24 animate-pulse bg-slate-50" aria-busy="true" />}>
      <ClosingContent {...props} />
    </Suspense>
  );
}

async function ClosingContent({ demo = true }: { demo?: boolean }) {
  const bn = await language(),
    result = await getSubscriptionPlans();
  return (
    <section className="mist">
      <div className="wrap flex flex-wrap justify-between items-center gap-6">
        <div>
          <h2>{bn ? "নিজের দোকান দিয়ে শুরু করুন" : "Set up your shop"}</h2>
          <Link prefetch={false} className="jump" href="/contact-sales">
            {bn ? "সাহায্য নিন" : "Talk to sales"} →
          </Link>
        </div>
        <Start
          demo={demo}
          days={
            result.status === "ok"
              ? catalog(result.plans).trial?.signupTrialDays
              : null
          }
        />
      </div>
    </section>
  );
}
export function Offers(props: { preview?: boolean }) {
  return (
    <Suspense fallback={<div className="min-h-24 animate-pulse bg-slate-50" aria-busy="true" />}>
      <OffersContent {...props} />
    </Suspense>
  );
}

async function OffersContent({ preview = false }) {
  const bn = await language(),
    r = await getSubscriptionPlans(),
    plans = r.status === "ok" ? r.plans : [],
    { paid, trial, onlinePayment } = catalog(plans);
  return (
    <>
      {trial && (
        <p className="mb-5">
          {bn
            ? trial.signupTrialDays?.toLocaleString("bn-BD") +
              " দিনের ট্রায়াল · কার্ড লাগবে না"
            : trial.signupTrialDays +
              " days free for eligible businesses · No card required"}
        </p>
      )}
      {paid.length ? (
        <PricingPlans plans={displayPlans(paid, bn)} preview={preview} />
      ) : (
        <div className="panel" role="status">
          {r.status === "ok"
            ? bn
              ? "এখন কোনো পেইড প্ল্যান দেখানো যাচ্ছে না।"
              : "No paid plans are listed right now."
            : bn
              ? "মূল্য আনা যায়নি।"
              : "We couldn’t load prices."}{" "}
          <a className="jump" href="/pricing">
            {bn ? "আবার চেষ্টা করুন" : "Retry pricing"}
          </a>{" "}
          ·{" "}
          <Link prefetch={false} className="jump" href="/contact-sales">
            {bn ? "যোগাযোগ" : "Contact sales"}
          </Link>
        </div>
      )}
      {plans.some(p => p.checkoutMode === "sandbox") && (
        <p role="status">{bn ? "পরীক্ষামূলক পেমেন্ট চালু আছে।" : "SSLCommerz sandbox · Test payments only"}</p>
      )}
      {onlinePayment === false && !preview && (
        <p className="my-4">
          {bn
            ? "অনলাইন পেমেন্ট চালু নেই।"
            : "Live online payment is unavailable."}{" "}
          <Link prefetch={false} className="jump" href="/contact">
            {bn ? "বিলিং সহায়তা" : "Billing help"} →
          </Link>
        </p>
      )}
      {preview && (
        <Link
          prefetch={false}
          href="/pricing"
          className="jump inline-block mt-5"
        >
          {bn ? "প্ল্যান তুলনা করুন" : "Compare plans"} →
        </Link>
      )}
    </>
  );
}
export async function Directory({
  industries: shop = false,
  preview = false,
}: {
  industries?: boolean;
  preview?: boolean;
}) {
  const bn = await language(),
    base = shop ? "/industries" : "/features",
    title = shop
      ? bn
        ? "আপনার ব্যবসার জন্য"
        : "Find your type of shop"
      : bn
        ? "প্রতিদিনের কাজ"
        : "Tools for the working day",
    H = preview ? "h2" : "h1";
  const entries = Object.entries(shop ? shops : modules);
  const groups =
    shop || preview
      ? [entries]
      : [
          entries.slice(0, 3),
          entries.slice(3, 7),
          entries.slice(7, 10),
          entries.slice(10),
        ];
  return (
    <>
      <span className="tag">
        {shop ? (bn ? "ব্যবসার ধরন" : "Solutions") : bn ? "সুবিধা" : "Features"}
      </span>
      <H>{title}</H>
      {groups.map((group, g) => (
        <div key={g}>
          {groups.length > 1 && (
            <h2 className="mt-12">
              {
                (bn
                  ? [
                      "কাউন্টার ও পণ্য",
                      "ক্রয় ও খাতা",
                      "আর্থিক হিসাব",
                      "বিক্রয় মাধ্যম ও পরিচালনা",
                    ]
                  : [
                      "Counter & stock",
                      "Purchasing & contacts",
                      "Money & reports",
                      "Channels & operations",
                    ])[g]
              }
            </h2>
          )}
          <div className="cards">
            {group
              .filter(
                ([key], i) =>
                  !preview ||
                  (shop
                    ? i < 6
                    : [
                        "point-of-sale",
                        "inventory",
                        "due-management",
                        "suppliers",
                        "finance",
                        "online-orders",
                      ].includes(key)),
              )
              .map(([key, name], i) => {
                const story = shop
                  ? industries[key as keyof typeof shops]
                  : features[key as keyof typeof modules];
                const iconIndex = shop ? i : 9 + (i % 2);
                return (
                  <a
                    className="panel"
                    key={key}
                    href={
                      key === "integrations"
                        ? "/integrations"
                        : base + "/" + key
                    }
                  >
                    <span
                      aria-hidden="true"
                      className="directory-icon"
                      style={{ backgroundPositionX: -24 * iconIndex }}
                    />
                    <h3>{name[+bn]}</h3>
                    <p>{story[bn ? 3 : 2]}</p>
                  </a>
                );
              })}
          </div>
        </div>
      ))}
      {preview && (
        <Link prefetch={false} className="jump" href={base}>
          {bn
            ? shop
              ? "সব ব্যবসা দেখুন"
              : "সব সুবিধা দেখুন"
            : "View all " + (shop ? "industries" : "features")}{" "}
          →
        </Link>
      )}
    </>
  );
}
export async function Detail({
  slug,
  shop = false,
}: {
  slug: string;
  shop?: boolean;
}) {
  const bn = await language(),
    data = shop ? industries : features;
  if (!Object.hasOwn(data, slug)) notFound();
  const [id, related, en, bd, flow, bdFlow] = shop
      ? industries[slug as keyof typeof shops]
      : features[slug as keyof typeof modules],
    base = shop ? "/industries" : "/features",
    name = (
      shop
        ? shops[slug as keyof typeof shops]
        : modules[slug as keyof typeof modules]
    )[+bn];
  return (
    <div className="market">
      <section className="wrap split">
        <div>
          <Link prefetch={false} className="jump" href={base}>
            ←{" "}
            {shop
              ? bn
                ? "ব্যবসার ধরন"
                : "Industries"
              : bn
                ? "সুবিধা"
                : "Features"}
          </Link>
          <h1 className="mt-6">{name}</h1>
          <p className="lead">{bn ? bd : en}</p>
          <ol>
            {(bn ? bdFlow : flow).split(" · ").map((step, i) => (
              <li className="py-3 border-t border-slate-200" key={step}>
                <span className="text-indigo-700 mr-4">0{i + 1}</span>
                {step}
              </li>
            ))}
          </ol>
        </div>
        <Scene id={id} />
      </section>
      <section className="wrap !pt-0">
        <h2>{bn ? "শুরু করার আগে" : "Before you start"}</h2>
        <details open>
          <summary>
            {bn ? "কীভাবে যাচাই করব?" : "What should I check first?"}
          </summary>
          <p>{scenes[id][bn ? 3 : 2]}</p>
        </details>
        <details>
          <summary>{bn ? "কোন প্ল্যান লাগবে?" : "Which plan do I need?"}</summary>
          <p>
            {[15, 17].includes(id)
              ? bn
                ? "শাখা ও কর্মীর সীমা দেখুন। একাধিক শাখার জন্য সেই অনুমতি লাগবে।"
                : "Check user and location caps. Branch transfers require multi-location access."
              : [12, 13].includes(id)
                ? bn
                  ? "লাভ ও শাখা তুলনার জন্য উন্নত রিপোর্ট দেখুন।"
                  : "Look for advanced reports for profit and branch comparisons."
                : [14].includes(id) || slug === "physical-and-online"
                  ? bn
                    ? "স্টোর সংযোগের ধরন ও সীমা মিলান।"
                    : "Match your hosted store, WooCommerce or API requirement to the connection limits."
                  : bn
                    ? "পণ্য, কর্মী ও শাখার সীমা দেখুন।"
                    : "Compare product, user and location limits. Ask sales to confirm any workflow the catalog does not list."}{" "}
            <Link prefetch={false} className="jump" href="/pricing">
              {bn ? "তুলনা" : "Compare plans"} →
            </Link>
          </p>
        </details>
        <div className="row mt-6">
          <Link
            prefetch={false}
            className="jump"
            href={
              related === "integrations"
                ? "/integrations"
                : "/features/" + related
            }
          >
            {modules[related][+bn]} →
          </Link>
          {slug === "integrations" && (
            <Link prefetch={false} href="/developers">
              Storefront API →
            </Link>
          )}
        </div>
      </section>
      <Closing />
    </div>
  );
}
export function Questions(props: { short?: boolean; standalone?: boolean }) {
  return (
    <Suspense fallback={<div className="min-h-24 animate-pulse bg-slate-50" aria-busy="true" />}>
      <QuestionsContent {...props} />
    </Suspense>
  );
}

async function QuestionsContent({ short = false, standalone = false }) {
  const bn = await language(),
    r = await getSubscriptionPlans(),
    days = r.status === "ok" ? catalog(r.plans).trial?.signupTrialDays : null;
  const faq = bn
    ? [
        [
          "ট্রায়াল কখন শুরু হয়?",
          days
            ? "যোগ্য ব্যবসা তৈরির পর " +
              days.toLocaleString("bn-BD") +
              " দিনের ট্রায়াল শুরু হয়। কার্ড লাগে না।"
            : "অ্যাকাউন্ট খুলতে কার্ড লাগে না। ব্যবসা তৈরির পর সাবস্ক্রিপশনে ট্রায়ালের অবস্থা দেখুন।",
        ],
        [
          "মেয়াদ শেষ হলে কী হবে?",
          "শুধু পড়ার অনুমতি থাকলে তথ্য দেখা যায়। নতুন বিক্রয়ের জন্য সাবস্ক্রিপশন চালু করুন।",
        ],
        [
          "আরও শাখা বা কর্মী যোগ করা যাবে?",
          "ব্যবহারকারী ও শাখার সীমা দেখুন। একাধিক শাখার জন্য সেই সুবিধাও লাগবে।",
        ],
        [
          "কীভাবে বিল দেব?",
          "অ্যাকাউন্টের বিলিং অংশে চালান ও উপলব্ধ পদ্ধতি দেখুন। পেমেন্ট না হলে সহায়তা নিন।",
        ],
        [
          "প্ল্যান বদলালে কী হয়?",
          "ট্রায়ালে প্ল্যান বদলালে সময় বাড়ে না। পেইড আপগ্রেডে আনুপাতিক বিল হয়। কম দামের প্ল্যান পরের মেয়াদে শুরু হয়।",
        ],
        [
          "নবায়ন বা বাতিল করব কীভাবে?",
          "অ্যাকাউন্টের সাবস্ক্রিপশন অংশে নবায়ন ও বাতিলের অপশন দেখুন। বাতিলের তারিখ নিশ্চিত করুন।",
        ],
        [
          "টাকা ফেরত চাইলে?",
          "ফেরত নীতি পড়ে যোগাযোগ পাতায় চালানের তথ্য দিন। কার্ডের তথ্য দেবেন না।",
        ],
      ]
    : [
        [
          "When does the trial start?",
          days
            ? "Eligible businesses get " +
              days +
              " days from business creation. No payment details are required."
            : "No card is required for registration. Check Subscription after business creation for confirmed trial eligibility and dates.",
        ],
        [
          "What happens after expiry?",
          "In read-only mode you can review records and access billing. Restore your subscription before recording more sales.",
        ],
        [
          "Can I add branches or employees?",
          "Check user and location limits first. More than one location also needs multi-location access.",
        ],
        [
          "Which payment methods can I use?",
          "Review invoices in Account → Billing. Available methods appear at checkout when enabled. Ask support if payment is unavailable.",
        ],
        [
          "Can I change plans?",
          "Switching during a trial keeps its end date. Paid upgrades are prorated. Lower or equal price changes take effect at period end.",
        ],
        [
          "How do I renew or cancel?",
          "Open Account → Subscription to review renewal and cancellation options. Check the effective date before confirming cancellation.",
        ],
        [
          "How do I request a refund?",
          "Review the refund policy and contact support with your invoice reference. Never send card details.",
        ],
      ];
  const rows = short ? faq.slice(0, 3) : faq;
  return (
    <div className="max-w-3xl mx-auto mt-12">
      {!standalone && <h2>{bn ? "সাধারণ প্রশ্ন" : "Common questions"}</h2>}
      {rows.map(([q, a]) => (
        <details key={q}>
          <summary>{q}</summary>
          <p>{a}</p>
        </details>
      ))}
      <div className="row mt-5">
        <Link
          prefetch={false}
          className="jump"
          href={short ? "/faq" : "/contact"}
        >
          {short
            ? bn
              ? "আরও প্রশ্ন"
              : "All questions"
            : bn
              ? "সহায়তা"
              : "Get support"}{" "}
          →
        </Link>
        <Link prefetch={false} href="/refund-policy">
          {bn ? "ফেরত নীতি" : "Refund policy"}
        </Link>
      </div>
      {!short && (
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{
            __html: JSON.stringify({
              "@context": "https://schema.org",
              "@type": "FAQPage",
              mainEntity: rows.map(([name, text]) => ({
                "@type": "Question",
                name,
                acceptedAnswer: { "@type": "Answer", text },
              })),
            }),
          }}
        />
      )}
    </div>
  );
}
