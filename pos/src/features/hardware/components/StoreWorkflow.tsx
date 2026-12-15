import {lazy,Suspense,type ReactNode} from "react";
import {useTranslation} from "react-i18next";
import {onStoreServer} from "@/api/axios";
import {usePermissions} from "@/hooks/usePermissions";
const StoreWork=lazy(()=>import("./StoreWork").then(m=>({default:m.StoreWork})));
const areas={
  dues:["collection,supplier","Customer and supplier payments","ক্রেতা ও সরবরাহকারীর পরিশোধ"],
  customers:["collection","Customer collections","ক্রেতার বাকি আদায়"],
  bills:["supplier","Supplier payments","সরবরাহকারীর পরিশোধ"],
  expenses:["spend,expense","Store expenses","দোকানের খরচ"],
  purchasing:["order,purchase","Orders and receiving","ক্রয় ও পণ্য গ্রহণ"],
  inventory:["count,damage","Stock counts and adjustments","মজুত গণনা ও সমন্বয়"],
  transfers:["dispatch,transfer","Warehouse transfers","গুদাম স্থানান্তর"],
  register:["all","Transactions and approvals","লেনদেন ও অনুমোদন"]
} as const;

export function StoreWorkflow({area,children}:{area:keyof typeof areas;children:ReactNode}){
  const {version}=usePermissions();
  const bn=useTranslation().i18n.language?.startsWith("bn");
  if(!onStoreServer())return <>{children}</>;
  const [filter,en,local]=areas[area];
  const keep=area==="customers"||area==="register";
  return <>
    <section className="mx-auto max-w-5xl space-y-3 p-4">
      <h2 className="text-lg font-semibold">{bn?local:en}</h2>
      <p className="text-sm">{bn?"শুধু আপনার বরাদ্দ করা কাজ এখানে আছে। নতুন বরাদ্দের জন্য মালিককে জানান।":
        "This counter shows your assigned work. Ask the owner to allocate any missing documents."}</p>
      <Suspense fallback={<p>{bn?"লোড হচ্ছে…":"Loading…"}</p>}>
        <StoreWork key={area+"-"+version} store area={filter}/>
      </Suspense>
    </section>
    {keep&&children}
  </>;
}
