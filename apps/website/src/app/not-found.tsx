import Link from "next/link";
import { language } from "@/lib/language";
export default async function Missing() {
  const bn = await language();
  return (
    <div className="market">
      <section className="wrap">
        <span className="tag">404</span>
        <h1>{bn ? "পাতাটি পাওয়া যায়নি" : "Page not found"}</h1>
        <div className="row mt-8">
          <Link className="action" href="/">
            {bn ? "প্রথম পাতা" : "Home"}
          </Link>
          <Link href="/help">{bn ? "সহায়তা" : "Help center"}</Link>
        </div>
      </section>
    </div>
  );
}
