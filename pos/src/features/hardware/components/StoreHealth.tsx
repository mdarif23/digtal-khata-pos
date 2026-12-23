import {fresh,type Connection} from "@/features/pos/public/counter-status";
export type Health={currency:string;backup:string|null;verified:string|null;sales:string;movements:string;payouts:string;unresolved:number};

export function printerWarning(state:string|null|undefined,bn:boolean){
  const messages:Record<string,[string,string]>={
    paper_out:["Load paper and check the last receipt","কাগজ দিন এবং শেষ রসিদ দেখুন"],
    jammed:["Clear the paper jam and check the last receipt","আটকে যাওয়া কাগজ সরিয়ে শেষ রসিদ দেখুন"],
    offline:["Check printer power and the Windows queue","প্রিন্টারের বিদ্যুৎ ও উইন্ডোজ কিউ দেখুন"],
    attention:["Check the printer display","প্রিন্টারের ডিসপ্লে দেখুন"],
    missing:["Check the assigned Windows printer","নির্ধারিত প্রিন্টার দেখুন"],
    unavailable:["Check Windows Print Spooler","উইন্ডোজ প্রিন্ট স্পুলার দেখুন"]
  };
  return messages[state??""]?.[bn?1:0];
}
export function StoreHealth({info,connection:c,bn,stale}:{info?:Health|undefined;connection:Connection|null;bn:boolean;stale:boolean}){
  const t=(en:string,local:string)=>bn?local:en;
  const time=(date?:string|null)=>date?new Date(date).toLocaleString(bn?"bn-BD":undefined):t("Unknown","অজানা");
  const current=!!c?.store && !stale;
  const online=current && fresh(c.sweep,150000);
  const bridge=current && fresh(c.bridge,90000);
  const warning=bridge?printerWarning(c.queue,bn):null;
  const review=!!(c?.disputed||c?.shiftError||info?.unresolved);
  const backup=fresh(info?.backup??null,86400000);
  const tiles=[
    [t("Store server","দোকান সার্ভার"),current&&c.ready?t("Running","চালু"):t("Verify connection","সংযোগ দেখুন"),!current||!c?.ready],
    [t("Cloud sync","ক্লাউড সিঙ্ক"),online?time(c.sweep):t("Check internet and cloud","ইন্টারনেট ও ক্লাউড দেখুন"),!online],
    [t("Hardware bridge","হার্ডওয়্যার ব্রিজ"),warning||(bridge?t("Connected","সংযুক্ত"):t("Verify bridge service","ব্রিজ সার্ভিস দেখুন")),!!warning||!bridge],
    [t("Backup verified","ব্যাকআপ যাচাই"),time(info?.backup),!backup],
    [t("Your access expires","আপনার প্রবেশের মেয়াদ"),time(c?.expires),!current||!c?.expires||Date.parse(c.expires)<Date.now()+3600000],
    [t("Reconciliation","হিসাব যাচাই"),!info||!current?t("Unknown","অজানা"):review?t("Review required","যাচাই প্রয়োজন"):c.pending?t("Waiting for upload","আপলোড বাকি"):t("No open sync issues","সিঙ্কে সমস্যা নেই"),!info||!current||review||!!c?.pending]
  ] as const;
  return <section className="space-y-3" aria-label={t("Store health","দোকানের অবস্থা")}>
    <h3 className="text-base font-semibold">{t("Store health","দোকানের অবস্থা")}</h3>
    <dl className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">{tiles.map(([name,value,attention])=>
      <div key={name} className={"rounded-lg border p-3 "+(attention?"border-amber-500/60 bg-amber-500/5":"")}>
        <dt className="text-xs text-muted-foreground">{name}</dt><dd className="mt-1 font-medium">{attention?"⚠ ":""}{value}</dd>
      </div>)}</dl>
    {info&&<div className="space-y-1">
      <p>{t("Last store verification","শেষ যাচাই")} · {time(info.verified)}</p>
      <p>{t("Awaiting upload","আপলোড বাকি")} · {current?c.pending:"—"} · {info.currency} · {t("Sales","বিক্রয়")} {info.sales} · {t("Cash movements","নগদ লেনদেন")} {info.movements} · {t("Refunds and voids","ফেরত ও বাতিল")} {info.payouts}</p>
      {review&&<p>{t("Check unresolved receipts and shift history before handling more cash.","আরও লেনদেনের আগে বাকি রসিদ ও শিফট যাচাই করুন।")}</p>}
      {!backup&&<p>{t("Ask the administrator to verify a fresh backup.","প্রশাসককে নতুন ব্যাকআপ যাচাই করতে বলুন।")}</p>}
    </div>}
  </section>;
}
