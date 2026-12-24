import Link from "next/link";
import { learning } from "@/lib/learning";
import { language } from "@/lib/language";
import { Closing } from "./sections";
import { titles } from "@/lib/seo";
export async function Guide({ slug }: { slug: string }) {
  const bn = await language(),
    name = titles(bn);
  return (
    <div className="market">
      <section className="wrap">
        <span className="tag">ezPos</span>
        <h1>{name["/" + slug]}</h1>
        <div className="mt-10">
          {learning[slug].map(([en, bd, body, bodyBn, url], i) => (
            <article
              className="grid md:grid-cols-[1fr_1.5fr] gap-4 border-t border-slate-200 py-8"
              key={en}
            >
              <div>
                <span className="text-indigo-700 font-semibold">0{i + 1}</span>
                <h2 className="mt-3">{bn ? bd : en}</h2>
              </div>
              <div>
                <p className="lead">{bn ? bodyBn : body}</p>
                <Link className="jump" href={url}>
                  {name[url] ?? (bn ? "এগিয়ে যান" : "Continue")} →
                </Link>
              </div>
            </article>
          ))}
        </div>
      </section>
      <Closing />
    </div>
  );
}
