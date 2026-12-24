import { useState } from "react";
import * as Crypto from "expo-crypto";
import { basketLine, verifiedPortion, quotationSplit, type QuotationExtras, type BasketPricing,
  type BasketResult, type HoldContext, type BasketMenu, type BasketReview, type GatewayMethod,
  type BranchQuoteDetail, type QuoteMethod } from "@ezpos/pos-core";
import type { Customer, Row } from "../../platform/cash";
import { useReceiptHistory } from "../receipts/useReceiptHistory";

export type BasketProps = {
  request: <T>(body:unknown) => Promise<T>;
  initial: BasketMenu;
  extras: QuotationExtras;
  advanced: boolean;
  rows: Row[];
  customer: Customer|null;
  bn: boolean;
  currency: string;
  busy: boolean;
  run: (work:()=>Promise<void>)=>Promise<void>;
  pricing: BasketPricing;
  finish: (rows?: Row[], paid?: boolean, restored?: BasketPricing & HoldContext)=>void;
};

export function useBaskets({request,initial,rows,pricing,extras,advanced,customer,bn,currency,run}: BasketProps) {
  const t = (en:string, b:string) => bn ? b : en;
  const [menu,setMenu] = useState(initial);
  const [waiting,setWaiting] = useState(initial.waiting);
  const [detail,setDetail] = useState<BranchQuoteDetail>();
  const receipts = useReceiptHistory({request, run});
  const [preview,setPreview] = useState<BasketReview>();
  const [search,setSearch] = useState("");
  const [name,setName] = useState("");
  const [notes,setNotes] = useState("");
  const [uncertain,setUncertain] = useState(false);
  const items=rows.map(r=>basketLine(r.variantId,{...r,uomConversionId:r.unit.id,conversionFactor:r.unit.factor}));
  const capable=advanced?{advanced:true,handoff:true,packs:true}:{};
  const [gateway,setGateway]=useState<GatewayMethod>();
  const gatewayLabel={card:t("Card","কার্ড"),bangla_qr:t("Bangla QR","বাংলা কিউআর")};
  const [method,setMethod]=useState<QuoteMethod>();
  const [cash,setCash]=useState("");
  const portion=gateway && detail && verifiedPortion(detail.total,cash,gateway,menu.gateways);
  const split=method && detail && quotationSplit(detail.total,cash,method,menu.methods);
  const labels={due:t("Customer due","ক্রেতার বাকি"),store_credit:t("Store credit","স্টোর ক্রেডিট"),loyalty_points:t("Loyalty points","লয়্যালটি পয়েন্ট")};
  const packed=items.some(i=>i.uomConversionId);
  const basic=!packed || advanced;
  const fees=!!(extras.delivery || extras.charges?.length);
  const offer={...(packed && {packs:true}),...pricing,...extras,items,customerId:customer?.id??null,notes};
  const money = (n:number) => currency+" "+n.toFixed(2);
  function reload() {
    void run(async()=>{
      const next = await request<BasketMenu>({action:"menu",verified:true,search,...capable});
      setMenu(next);
      setWaiting(next.waiting);
      setPreview(undefined);
      setUncertain(false);
    });
  }
  function write(body:{action:BasketResult["action"]} & Record<string,unknown>) {
    void run(async()=>{
      const key=Crypto.randomUUID();
      setUncertain(true);
      setDetail(undefined);setGateway(undefined);setMethod(undefined);setCash("");
      const result=await request<BasketResult>({...body,key});
      if (result.key!==key || result.action!==body.action) throw Error("Check the saved basket.");
      setWaiting(result);
      setUncertain(false);
    });
  }
  return {
    t, money, menu, waiting, setWaiting, receipts, detail, setDetail, preview, setPreview, search, setSearch,
    name, setName, notes, setNotes, uncertain, items, capable, gateway, setGateway, gatewayLabel, method, setMethod,
    cash, setCash, portion, split, labels, packed, basic, fees, offer, reload, write,
  };
}

export type BasketState = ReturnType<typeof useBaskets>;
