import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { ArrowUpRight, CircleCheck, Download, Globe, Monitor, ShieldCheck, Smartphone } from "lucide-react";
import { downloadPage } from "@/lib/downloads";
import { language } from "@/lib/language";
import { WebAccess } from "./web-access";
import styles from "./page.module.css";

export async function generateMetadata() {
  return { title: (await language()) ? "ডাউনলোড" : "Downloads", robots: { index: false, follow: false } };
}

export default async function DownloadPage() {
  const page = downloadPage((await headers()).get("host"));
  if (!page) notFound();
  const { installers } = page;
  const bn = await language();
  const t = (en: string, bangla: string) => bn ? bangla : en;
  const size = new Intl.NumberFormat(bn ? "bn-BD" : "en", { maximumFractionDigits: 1 });
  return (
    <div className={styles.page}>
      <div className={styles.hero}>
        <div className={styles.inner}>
          <div>
            <p className={styles.eyebrow}>ezPos &nbsp; / &nbsp; {t("Downloads", "ডাউনলোড")}</p>
            <h1>{t("Choose your device", "ডিভাইস বেছে নিন")}</h1>
            <p>{installers
              ? t("Set up your shop once in Web POS. Sign in with the same account on each device to keep sales and stock in sync.",
                "ওয়েব POS-এ একবার দোকান তৈরি করুন। বিক্রি ও স্টকের তথ্য মিলিয়ে রাখতে সব ডিভাইসে একই অ্যাকাউন্টে লগইন করুন।")
              : t("You can use Web POS now. Windows and Android downloads are paused.",
                "এখনই ওয়েব POS ব্যবহার করতে পারেন। উইন্ডোজ ও অ্যান্ড্রয়েড অ্যাপ ডাউনলোড আপাতত বন্ধ আছে।")}</p>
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
            <p>{t("Create your account and confirm your shop name in the dashboard. You can sell from your browser without installing anything.",
              "অ্যাকাউন্ট খুলে ড্যাশবোর্ডে দোকানের নাম নিশ্চিত করুন। কিছু ইনস্টল না করেই ব্রাউজার থেকে বিক্রি করতে পারবেন।")}</p>
            <WebAccess />
          </article>
          {[
            { Icon: Monitor, name: "Windows", format: "x64 · EXE", file: installers?.windows,
              detail: t("For a checkout PC with a receipt printer, scanner and cash drawer.",
                "রসিদ প্রিন্টার, স্ক্যানার ও ক্যাশ ড্রয়ারসহ কাউন্টারের কম্পিউটারের জন্য।") },
            { Icon: Smartphone, name: "Android", format: "ARM64 · APK", file: installers?.android,
              detail: t("Use your phone as a register and scan product barcodes with its camera. Requires Android 7.0 or later.",
                "ফোনকে কাউন্টার হিসেবে ব্যবহার করুন এবং ক্যামেরা দিয়ে পণ্যের বারকোড স্ক্যান করুন। অ্যান্ড্রয়েড ৭.০ বা পরের সংস্করণ প্রয়োজন।") },
          ].map(({ Icon, name, format, detail, file }) => (
            <article key={name}>
              <div className={styles.top}>
                <Icon size={30} aria-hidden />
                {file
                  ? <span className={styles.live}><CircleCheck size={15} aria-hidden />v{file.version}</span>
                  : <span>{t("Paused", "আপাতত বন্ধ")}</span>}
              </div>
              <h2>{name}</h2>
              <p>{detail}</p>
              <div className={styles.format}>{format}{file && ` · ${size.format(file.bytes / 1_000_000)} MB`}</div>
              {file && <>
                <a className={styles.access} href={file.url} referrerPolicy="no-referrer">
                  <Download size={18} aria-hidden />
                  {t(`Download for ${name}`, `${name} ডাউনলোড করুন`)}
                </a>
                <details className={styles.digest}>
                  <summary>{t("View SHA-256 checksum", "SHA-256 চেকসাম দেখুন")}</summary>
                  <code dir="ltr">{file.sha256}</code>
                </details>
              </>}
            </article>
          ))}
        </div>
        <section className={styles.setup} aria-labelledby="setup">
          <h2 id="setup">{t("Set up your register", "কাউন্টার সেট আপ করুন")}</h2>
          <p>{t("Choose the same shop and branch on every device. Use a separate till for each device that takes payments.",
            "সব ডিভাইসে একই দোকান ও শাখা বেছে নিন। পেমেন্ট নেওয়ার জন্য প্রতিটি ডিভাইসে আলাদা কাউন্টার ব্যবহার করুন।")}</p>
          <details>
            <summary>{t("Pair a Windows PC", "উইন্ডোজ পিসি সংযুক্ত করুন")}</summary>
            <ol>
              <li>{t("In Web POS, go to Settings → Hardware → Device access. Add a terminal for this PC or select an unused one.",
                "ওয়েব POS-এ Settings → Hardware → Device access খুলুন। এই পিসির জন্য নতুন টার্মিনাল যোগ করুন অথবা অব্যবহৃত একটি বেছে নিন।")}</li>
              <li>{t("Choose Issue PC code. Enter the business, location and terminal IDs and the one-time code in the Windows app. Keep this code private.",
                "Issue PC code চাপুন। উইন্ডোজ অ্যাপে ব্যবসা, শাখা ও টার্মিনালের আইডি এবং একবার ব্যবহারযোগ্য কোডটি লিখুন। কোডটি গোপন রাখুন।")}</li>
              <li>{t("Sign in. Confirm that the terminal has no unsent sales before choosing Open register.",
                "লগইন করুন। টার্মিনালে কোনো বিক্রি সিঙ্ক বাকি নেই নিশ্চিত করে Open register চাপুন।")}</li>
            </ol>
          </details>
          <details>
            <summary>{t("Sell from an Android phone", "অ্যান্ড্রয়েড ফোন থেকে বিক্রি করুন")}</summary>
            <ol>
              <li>{t("Sign in, find your shop and branch, then choose Phone register.",
                "লগইন করে আপনার দোকান ও শাখা খুঁজুন। তারপর Phone register বেছে নিন।")}</li>
              <li>{t("For a new owner register, select Use my phone as a till. If you already have a terminal, choose Use assigned till and enter the details from your manager.",
                "মালিক হিসেবে নতুন কাউন্টার খুলতে Use my phone as a till বেছে নিন। আগে থেকেই টার্মিনাল থাকলে Use assigned till বেছে নিয়ে ম্যানেজারের দেওয়া তথ্য লিখুন।")}</li>
              <li>{t("Check your opening cash and stock before ringing up your first sale.",
                "প্রথম বিক্রির আগে শুরুর নগদ টাকা ও স্টক যাচাই করুন।")}</li>
            </ol>
          </details>
          <details>
            <summary>{t("Use two registers or prepare for an outage", "একাধিক কাউন্টার বা অফলাইনে বিক্রি")}</summary>
            <p>{t("In Web POS → Settings → Hardware, allow separate registers for one cashier if needed. Each register keeps its own cash total.",
              "ওয়েব POS → Settings → Hardware থেকে প্রয়োজনে একজন ক্যাশিয়ারের জন্য আলাদা কাউন্টার চালু করুন। প্রতি কাউন্টারের নগদ হিসাব আলাদা থাকে।")}</p>
            <p>{t("For offline cash, open a BDT shift. The owner can select its terminal under Device access, check offline cash access and grant permission. Reserve each basket while online and sync when you reconnect.",
              "অফলাইনে নগদ বিক্রির জন্য টাকায় (BDT) শিফট খুলুন। মালিক Device access থেকে টার্মিনাল বেছে অফলাইন অনুমতি দিতে পারেন। অনলাইনে থাকতেই প্রতিটি বাস্কেট সংরক্ষণ করুন। সংযোগ ফিরলে সিঙ্ক করুন।")}</p>
          </details>
          <details>
            <summary>{t("Update an existing installation", "ইনস্টল করা অ্যাপ আপডেট করুন")}</summary>
            <p>{t("Connect to the internet and sync pending sales first. Install the newer version over your existing app. If the publisher or signature does not match, stop and contact support. Keep the existing app and its data.",
              "ইন্টারনেটে যুক্ত হয়ে আগে বাকি বিক্রিগুলো সিঙ্ক করুন। বর্তমান অ্যাপের ওপর নতুন সংস্করণ ইনস্টল করুন। প্রকাশক বা স্বাক্ষর না মিললে থামুন এবং সহায়তা নিন। আগের অ্যাপ ও তথ্য মুছবেন না।")}</p>
          </details>
        </section>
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
