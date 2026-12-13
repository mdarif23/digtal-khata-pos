import { Offers } from "@/components/marketing/sections";
import { Closing, Questions } from "@/components/marketing/sections";
import { language } from "@/lib/language";
export default async function Page() {
  const bn = await language();
  return (
    <div className="market">
      <section className="wrap">
        <h1>{bn ? "প্ল্যান ও মূল্য" : "Plans and pricing"}</h1>
        <p className="lead">
          {bn
            ? "ব্যবসার চাহিদা অনুযায়ী তুলনা করুন।"
            : "Compare limits and tools for your business."}
        </p>
        <Offers />
        <Questions />
      </section>
      <Closing />
    </div>
  );
}
