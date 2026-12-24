import { Suspense } from "react";
import { Monitor, ShieldCheck, UserRoundCheck } from "lucide-react";
import { language } from "@/lib/language";
import { getSubscriptionPlans } from "@/lib/api/subscription-plans";
import { catalog } from "@/lib/catalog";
import { Start } from "@/components/marketing/start";
import { PosPreview } from "@/components/marketing/pos-preview";
import { Tour } from "@/components/marketing/tour";
import {
  Directory,
  Questions,
  Offers,
  Closing,
} from "@/components/marketing/sections";
async function HeroActions() {
  const result = await getSubscriptionPlans();
  return (
    <Start
      days={
        result.status === "ok"
          ? catalog(result.plans).trial?.signupTrialDays
          : null
      }
    />
  );
}
export default async function Home() {
  const bn = await language();
  return (
    <div className="market home">
      <section className="wrap split">
        <div>
          <span className="tag">
            {bn ? "বাংলাদেশের খুচরা ব্যবসার জন্য" : "Retail POS for Bangladesh"}
          </span>
          <h1>
            {bn ? (
              <>
                আপনার দোকানের পুরো হিসাব <span>এক জায়গায়।</span>
              </>
            ) : (
              <>
                Run your shop <span>from one place.</span>
              </>
            )}
          </h1>
          <p className="lead">
            {bn
              ? "কাউন্টারে বিক্রি করুন, স্টক দেখুন আর ক্রেতার বাকি ও সরবরাহকারীর পাওনা মিলিয়ে নিন একই ব্রাউজারে।"
              : "Ring up sales, check stock and see who owes you money. Keep purchases, expenses and online orders alongside your counter sales."}
          </p>
          <Suspense fallback={<Start />}>
            <HeroActions />
          </Suspense>
          <p className="mt-4 text-sm">
            {bn
              ? "অ্যাকাউন্ট খুলতে কার্ড লাগে না।"
              : "No card needed to create your account."}
          </p>
        </div>
        <PosPreview />
      </section>
      <div className="mist">
        <div className="wrap flex justify-around flex-wrap gap-5 py-6 text-sm font-semibold">
          {(
            [
              [Monitor, "Works in your browser", "ব্রাউজারে চলে"],
              [
                ShieldCheck,
                "Separate business access",
                "প্রতি ব্যবসার আলাদা প্রবেশাধিকার",
              ],
              [UserRoundCheck, "Staff permissions", "কর্মীর অনুমতি"],
            ] as const
          ).map(([Icon, en, bd]) => (
            <div className="row" key={String(en)}>
              <Icon className="text-emerald-700" size={21} />
              {String(bn ? bd : en)}
            </div>
          ))}
        </div>
      </div>
      <section className="wrap">
        <Suspense fallback={null}>
          <Tour modes />
        </Suspense>
      </section>
      <section className="mist">
        <div className="wrap">
          <Directory preview />
        </div>
      </section>
      <section className="wrap">
        <Directory industries preview />
      </section>
      <section className="mist">
        <div className="wrap split">
          <div>
            <span className="tag">ezPos</span>
            <h2>
              {bn ? "প্রথম বিক্রয়ের প্রস্তুতি" : "From setup to your first receipt"}
            </h2>
            <a className="jump" href="/hardware">
              {bn
                ? "প্রিন্টার ও স্ক্যানার গাইড"
                : "Check printer and scanner setup"}{" "}
              →
            </a>
          </div>
          <div>
            {(bn
              ? [
                  "অ্যাকাউন্ট খুলুন",
                  "ব্যবসা ও শাখার তথ্য দিন",
                  "পণ্য ও প্রারম্ভিক স্টক যোগ করুন",
                  "বিক্রয় লিখে রসিদ দেখুন",
                ]
              : [
                  "Create your account",
                  "Set up a business and location",
                  "Add products and opening stock",
                  "Record a sale and check the receipt",
                ]
            ).map((s, i) => (
              <a
                href={
                  [
                    "/sign-up",
                    "/getting-started",
                    "/migration",
                    "/features/receipts",
                  ][i]
                }
                className="flex gap-6 py-4 border-b border-slate-200 font-semibold"
                key={s}
              >
                <span className="text-indigo-700">0{i + 1}</span>
                {s} →
              </a>
            ))}
          </div>
        </div>
      </section>
      <Suspense fallback={null}>
        <section className="wrap">
          <h2>{bn ? "সাবস্ক্রিপশন" : "Plans for your shop"}</h2>
          <Offers preview />
          <Questions short />
        </section>
        <Closing />
      </Suspense>
    </div>
  );
}
