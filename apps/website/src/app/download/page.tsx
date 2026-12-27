import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { ArrowUpRight, CircleCheck, Globe, Monitor, ShieldCheck, Smartphone } from "lucide-react";
import { downloadPreview } from "@/lib/download-preview";
import { language } from "@/lib/language";
import { WebAccess } from "./web-access";
import styles from "./page.module.css";

export async function generateMetadata() {
  return { title: (await language()) ? "ডাউনলোড" : "Downloads", robots: { index: false, follow: false } };
}

export default async function DownloadPage() {
  if (!downloadPreview((await headers()).get("host"))) notFound();
  const bn = await language();
  const t = (en: string, bangla: string) => bn ? bangla : en;
  return (
    <div className={styles.page}>
      <div className={styles.hero}>
        <div className={styles.inner}>
          <div>
            <p className={styles.eyebrow}>ezPos &nbsp; / &nbsp; {t("Downloads", "ডাউনলোড")}</p>
            <h1>{t("Choose your device", "ডিভাইস বেছে নিন")}</h1>
            <p>{t("Start selling in your browser today. We’re testing the Windows and Android apps before making them available to download.",
              "আজই ব্রাউজারে বিক্রি শুরু করুন। ডাউনলোডের জন্য উন্মুক্ত করার আগে আমরা উইন্ডোজ ও অ্যান্ড্রয়েড অ্যাপ পরীক্ষা করছি।")}</p>
          </div>
          <div className={styles.devices} aria-hidden="true">
            <div className={styles.screen}><div className={styles.tile} /><strong>ezPos</strong></div>
            <div className={styles.phone}><div className={styles.tile} /></div>
          </div>
        </div>
      </div>
      <div className={styles.content}>
        <div className={styles.cards}>
          <article>
            <div className={styles.top}>
              <Globe aria-hidden size={30} />
              <span className={styles.live}><CircleCheck size={15} aria-hidden />{t("Available", "চালু আছে")}</span>
            </div>
            <h2>{t("Web POS", "ওয়েব POS")}</h2>
            <p>{t("Sign in and choose your shop. No installation required.", "লগইন করে দোকান বেছে নিন। কিছু ইনস্টল করতে হবে না।")}</p>
            <WebAccess />
          </article>
          {[
            { Icon: Monitor, name: "Windows", format: "x64 · EXE",
              detail: t("For a checkout PC with a receipt printer, scanner and cash drawer.",
                "রসিদ প্রিন্টার, স্ক্যানার ও ক্যাশ ড্রয়ারসহ কাউন্টারের কম্পিউটারের জন্য।") },
            { Icon: Smartphone, name: "Android", format: "ARM64 · APK",
              detail: t("For taking sales on an Android phone. Google Play and direct downloads are on hold.",
                "অ্যান্ড্রয়েড ফোনে বিক্রির জন্য। গুগল প্লে ও সরাসরি ডাউনলোড এখনো চালু হয়নি।") },
          ].map(({ Icon, name, format, detail }) => (
            <article key={name}>
              <div className={styles.top}>
                <Icon size={30} aria-hidden />
                <span>{t("In testing", "পরীক্ষাধীন")}</span>
              </div>
              <h2>{name}</h2>
              <p>{detail}</p>
              <div className={styles.format}>{format}</div>
            </article>
          ))}
        </div>
        <aside className={styles.advice}>
          <ShieldCheck size={26} aria-hidden />
          <div>
            <h2>{t("Keep your shop safe", "দোকানের তথ্য সুরক্ষিত রাখুন")}</h2>
            <p>{t("Avoid installers shared in messages. If someone sends you an ezPos file, check with our team before opening it.",
              "মেসেজে পাওয়া ইনস্টলার ব্যবহার করবেন না। কেউ ezPos ফাইল পাঠালে খোলার আগে আমাদের সঙ্গে কথা বলুন।")}</p>
          </div>
          <a href="/contact">{t("Contact us", "যোগাযোগ করুন")} <ArrowUpRight size={17} aria-hidden /></a>
        </aside>
      </div>
    </div>
  );
}
