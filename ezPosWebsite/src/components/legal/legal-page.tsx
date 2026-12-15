import { language } from "@/lib/language";
import { Container } from "@/components/ui/container";

const labels: Record<string, string> = {
  "The service": "সেবা",
  "Accounts and security": "অ্যাকাউন্ট ও নিরাপত্তা",
  "Trials, subscriptions and billing": "ট্রায়াল, সাবস্ক্রিপশন ও বিল",
  "Acceptable use": "ব্যবহারের নিয়ম",
  "Your data": "আপনার তথ্য",
  "Availability and changes": "সেবার প্রাপ্যতা ও পরিবর্তন",
  "Governing law": "প্রযোজ্য আইন",
  "Information we collect": "যেসব তথ্য সংগ্রহ করি",
  "How we use information": "তথ্যের ব্যবহার",
  Cookies: "কুকি",
  "Data sharing": "তথ্য শেয়ার করা",
  "Data security": "তথ্যের নিরাপত্তা",
  "Data retention and deletion": "তথ্য সংরক্ষণ ও মুছে ফেলা",
  "Your choices": "আপনার বিকল্প",
  "Cancelling a subscription": "সাবস্ক্রিপশন বাতিল",
  Refunds: "টাকা ফেরত",
  "Failed and duplicate payments": "ব্যর্থ ও একাধিকবার হওয়া পেমেন্ট",
  Trials: "ট্রায়াল",
  "How to request a refund": "টাকা ফেরত চাওয়ার পদ্ধতি",
};
function sectionId(heading: string) {
  return heading
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
}
export interface LegalSection {
  heading: string;
  paragraphs: string[];
  bangla: string[];
}

/**
 * Shared layout for the legal pages (terms, privacy, refund policy).
 * Content is data-driven so every legal page reads consistently.
 */
export async function LegalPage({
  title,
  banglaTitle,
  banglaIntro,
  updated,
  intro,
  sections,
}: {
  title: string;
  banglaTitle: string;
  banglaIntro: string;
  updated: string;
  intro?: string;
  sections: LegalSection[];
}) {
  const bn = await language();
  return (
    <section lang={bn ? "bn" : "en"} className="py-16 sm:py-24">
      <Container className="max-w-3xl">
        <h1 className="text-3xl font-semibold tracking-tight text-slate-900">
          {bn ? banglaTitle : title}
        </h1>
        <p className="mt-2 text-sm text-slate-500">
          {bn ? "সর্বশেষ হালনাগাদ" : "Last updated"} ·{" "}
          <span lang="en">{updated}</span>
        </p>
        {bn && (
          <nav
            lang="bn"
            aria-label="সূচিপত্র"
            className="mt-6 rounded-xl bg-slate-50 p-5"
          >
            <p>
              বোঝার সুবিধার জন্য বাংলা অনুবাদ দেওয়া হয়েছে। প্রতিটি অংশের নিচে মূল
              ইংরেজি লেখা পড়তে পারেন।
            </p>
            <ul className="mt-3 grid gap-2 sm:grid-cols-2">
              {sections.map(({ heading }) => (
                <li key={heading}>
                  <a
                    className="inline-block py-1 text-indigo-700 underline underline-offset-4"
                    href={"#" + sectionId(heading) + "-heading"}
                  >
                    {labels[heading] ?? heading}
                  </a>
                </li>
              ))}
            </ul>
          </nav>
        )}
        {intro ? (
          <p className="mt-6 text-base leading-7 text-slate-600">
            {bn ? banglaIntro : intro}
          </p>
        ) : null}
        {bn && <English heading={title} paragraphs={intro ? [intro] : []} />}
        <div className="mt-10 space-y-10">
          {sections.map((section) => {
            const anchor = sectionId(section.heading);
            return (
              <section key={anchor} aria-labelledby={`${anchor}-heading`}>
                <h2
                  id={`${anchor}-heading`}
                  className="scroll-mt-28 text-lg font-semibold text-slate-900"
                >
                  {bn ? labels[section.heading] : section.heading}
                </h2>
                <div className="mt-3 space-y-3 text-sm leading-7 text-slate-600">
                  {(bn ? section.bangla : section.paragraphs).map(
                    (paragraph) => (
                      <p key={paragraph.slice(0, 48)}>{paragraph}</p>
                    ),
                  )}
                </div>
                {bn && <English {...section} />}
              </section>
            );
          })}
        </div>
      </Container>
    </section>
  );
}

function English({
  heading,
  paragraphs,
}: Pick<LegalSection, "heading" | "paragraphs">) {
  return (
    <details className="mt-4 rounded-lg border border-slate-200 px-4">
      <summary className="cursor-pointer py-3 font-medium text-indigo-700">
        মূল ইংরেজি · <span lang="en">{heading}</span>
      </summary>
      <div
        lang="en"
        className="space-y-3 pb-4 text-sm leading-7 text-slate-700"
      >
        {paragraphs.map((p) => (
          <p key={p}>{p}</p>
        ))}
      </div>
    </details>
  );
}
