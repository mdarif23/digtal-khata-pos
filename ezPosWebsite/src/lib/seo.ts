import { links } from "./directory";
import { features, industries } from "./workflows";
import { learning } from "./learning";
export const origin = (
  process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:3001"
).replace(/\/+$/, "");
export function titles(bn: boolean): Record<string, string> {
  return {
    "/": bn
      ? "বাংলাদেশের দোকানের জন্য পিওএস সফটওয়্যার"
      : "Retail POS software for Bangladesh",
    ...Object.fromEntries(
      links(bn).flatMap((g) => g.items.map((a) => [a.href, a.name])),
    ),
    "/terms": bn ? "ব্যবহারের শর্তাবলি" : "Terms and Conditions",
    "/privacy": bn ? "গোপনীয়তা নীতি" : "Privacy Policy",
    "/refund-policy": bn ? "টাকা ফেরত নীতি" : "Refund Policy",
  };
}
export function description(path: string, bn: boolean) {
  const descriptions: Record<string, string[]> = {
    "/terms": [
      "Read the terms for using ezPos, including accounts, subscriptions and data access.",
      "ezPos ব্যবহারের শর্ত, অ্যাকাউন্ট, সাবস্ক্রিপশন ও তথ্যের অধিকার সম্পর্কে পড়ুন।",
    ],
    "/privacy": [
      "Learn how ezPos collects, uses and protects your business information.",
      "ezPos কীভাবে আপনার ব্যবসার তথ্য সংগ্রহ, ব্যবহার ও সুরক্ষা করে তা জানুন।",
    ],
    "/refund-policy": [
      "Review ezPos subscription cancellations, duplicate charges and refund requests.",
      "ezPos সাবস্ক্রিপশন বাতিল, একাধিকবার টাকা কাটা ও টাকা ফেরতের নিয়ম জানুন।",
    ],
    "/": [
      "Track shop sales, inventory and customer dues with ezPos. Try the interactive checkout and compare retail plans for Bangladesh.",
      "ezPos দিয়ে দোকানের বিক্রি, স্টক ও ক্রেতার বাকি হিসাব রাখুন। ডেমোতে বিক্রি করে দেখুন এবং প্যাকেজের তুলনা করুন।",
    ],
    "/demo": [
      "Try a sample sale and see how product photos move from the ezPos media library to your online shop.",
      "নমুনা বিক্রি করে দেখুন। মিডিয়া লাইব্রেরির ছবি অনলাইন দোকানে কীভাবে দেখা যায় তা জানুন।",
    ],
    "/pricing": [
      "Compare ezPos subscription prices and usage limits to choose a plan for your shop.",
      "দোকানের জন্য প্যাকেজ বাছতে ezPos-এর সাবস্ক্রিপশন মূল্য ও ব্যবহারের সীমা তুলনা করুন।",
    ],
    "/contact-sales": [
      "Talk to the ezPos team about your shop, plan options and switching from another system.",
      "আপনার দোকান, প্যাকেজ ও অন্য সফটওয়্যার থেকে তথ্য আনা নিয়ে ezPos দলের সঙ্গে কথা বলুন।",
    ],
  };
  if (Object.hasOwn(descriptions, path)) return descriptions[path][bn ? 1 : 0];
  const slug = path.split("/").pop()!;
  const story = path.startsWith("/industries/")
    ? industries[slug as keyof typeof industries]
    : features[slug as keyof typeof features];
  return (
    story?.[bn ? 3 : 2] ??
    (Object.hasOwn(learning, slug)
      ? learning[slug][0][bn ? 3 : 2]
      : undefined) ??
    titles(bn)[path] +
      (bn
        ? " · ezPos দিয়ে দোকানের বিক্রয়, স্টক ও বাকি হিসাব রাখুন।"
        : " · Explore ezPos checkout, inventory and customer dues for retail shops in Bangladesh.")
  );
}
export function englishOnly(path: string) {
  return path === "/developers";
}
export function alternate(path: string): Record<string, string> {
  const en = origin + path;
  return englishOnly(path) ? { en } : { en, bn: en + "?lang=bn" };
}
