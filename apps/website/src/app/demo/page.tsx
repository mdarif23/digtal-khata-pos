import Link from "next/link";
import Image from "next/image";
import { language } from "@/lib/language";
import { Tour } from "@/components/marketing/tour";
import { Closing } from "@/components/marketing/sections";

export default async function Page() {
  const bn = await language();
  const screens = [
    {
      src: "/demo/media-library-mobile.png",
      title: bn ? "মোবাইলে ছবি বাছাই" : "Choose a photo on mobile",
      text: bn
        ? "ফাইল বা পণ্যের নাম দিয়ে আগে আপলোড করা ছবি খুঁজুন।"
        : "Find an uploaded image by file or product name.",
      alt: bn
        ? "মিডিয়া লাইব্রেরিতে শার্টের ছবি ও অনুসন্ধানের ঘর"
        : "Media library with a search field and shirt thumbnails",
      width: 390,
      height: 850,
    },
    {
      src: "/demo/media-storefront.png",
      title: bn ? "ক্রেতার চোখে পণ্যের পৃষ্ঠা" : "See what shoppers see",
      text: bn
        ? "ক্রেতা শার্টের ছয়টি ছবি দেখে পরিমাণ বেছে কার্টে যোগ করতে পারেন।"
        : "Shoppers can browse six shirt photos, choose a quantity and add the shirt to their cart.",
      alt: bn
        ? "অনলাইন স্টোরে শার্টের গ্যালারি, দাম ও কার্টে যোগ করার বোতাম"
        : "Online product page with a shirt gallery, price and Add to cart button",
      width: 1280,
      height: 1084,
    },
  ];
  return (
    <div className="market">
      <section className="wrap">
        <Tour />
      </section>
      <section
        className="wrap border-t border-slate-200"
        aria-labelledby="screens"
      >
        <span className="tag">{bn ? "পণ্যের ছবি" : "Product photos"}</span>
        <h2 id="screens">
          {bn
            ? "মিডিয়া লাইব্রেরি থেকে অনলাইন স্টোরে"
            : "From your library to your online store"}
        </h2>
        <p className="lead">
          {bn
            ? "পরীক্ষামূলক স্টোরের স্ক্রিনশট। বড় করে দেখতে ছবিতে চাপুন।"
            : "These screenshots use a test catalog. Select a screen to open it at full size."}
        </p>
        <div className="mt-8 grid gap-6 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
          {screens.map((screen) => (
            <figure key={screen.src} className="min-w-0">
              <a
                className="grid h-96 place-items-center rounded-2xl border border-slate-200 bg-slate-50 p-3 md:h-[440px]"
                href={screen.src}
              >
                <Image
                  unoptimized
                  loading="lazy"
                  className="h-full min-h-0 max-h-[358px] w-full object-contain md:max-h-[414px]"
                  src={screen.src}
                  alt={screen.alt}
                  width={screen.width}
                  height={screen.height}
                />
              </a>
              <figcaption className="mt-4">
                <strong>{screen.title}</strong>
                <p className="mt-1 text-slate-600">{screen.text}</p>
              </figcaption>
            </figure>
          ))}
        </div>
        <Link
          href="/pricing"
          className="mt-6 inline-flex py-3 font-semibold text-indigo-700 underline underline-offset-4"
        >
          {bn
            ? "প্যাকেজের দাম ও ব্যবহারের সীমা তুলনা করুন"
            : "Compare plan prices and usage limits"}
        </Link>
      </section>
      <Closing demo={false} />
    </div>
  );
}
