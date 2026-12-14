import { Questions } from "@/components/marketing/sections";
import { Closing } from "@/components/marketing/sections";
import { language } from "@/lib/language";
export default async function Page() {
  const bn = await language();
  return (
    <div className="market">
      <section className="wrap max-w-3xl">
        <h1>{bn ? "প্রশ্নোত্তর" : "Frequently asked questions"}</h1>
        <Questions standalone />
      </section>
      <Closing />
    </div>
  );
}
