import Link from "next/link";
import { ContactForm } from "../forms/contact-form";
import { language } from "@/lib/language";
export async function Contact({ sales = false }) {
  const bn = await language(),
    number = process.env.EZPOS_WHATSAPP;
  return (
    <div className="market mist">
      <section className="wrap split">
        <div>
          <span className="tag">ezPos</span>
          <h1>
            {sales
              ? bn
                ? "বিক্রয় দলের সঙ্গে কথা বলুন"
                : "Talk to sales"
              : bn
                ? "কীভাবে সাহায্য করতে পারি?"
                : "How can we help?"}
          </h1>
          <p className="lead">
            {sales
              ? bn
                ? "কী বিক্রি করেন, কতটি শাখা ও কর্মী আছে এবং কোন কাজের ডেমো চান জানিয়ে দিন।"
                : "Tell us what you sell, how many locations and users you have, and which workflow you would like to see."
              : bn
                ? "সাধারণ প্রশ্ন, অংশীদারত্ব বা প্রযুক্তিগত সমস্যার কথা জানান। পাসওয়ার্ড বা কার্ডের তথ্য দেবেন না।"
                : "Send a general question, partnership inquiry or technical issue. Leave out passwords, payment details and customer records."}
          </p>
          {[
            [
              sales ? "/demo" : "/contact-sales",
              sales ? "Explore demo" : "Sales & demo",
              sales ? "ডেমো দেখুন" : "বিক্রয় ও ডেমো",
            ],
            [
              "/account/support",
              "Account and billing support",
              "অ্যাকাউন্ট ও বিলিং সহায়তা",
            ],
            ["/forgot-password", "Reset password", "পাসওয়ার্ড পুনরুদ্ধার"],
          ].map(([href, en, bd]) => (
            <Link
              key={href}
              href={href}
              className="jump block py-3 border-t border-slate-200"
            >
              {bn ? bd : en} →
            </Link>
          ))}
          {number && /^[1-9]\d{7,14}$/.test(number) && (
            <a className="jump" href={"https://wa.me/" + number}>
              WhatsApp ↗
            </a>
          )}
        </div>
        <div className="panel">
          <ContactForm sales={sales} />
        </div>
      </section>
    </div>
  );
}
