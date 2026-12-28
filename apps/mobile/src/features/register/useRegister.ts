import { useCatalog } from "./useCatalog";
import { idleCatalog } from "../../platform/stockRefresh";
import { Rejected } from "../../platform/session/transport";
import type { BasketPricing, BundleOffer, BasketDiscount } from "@ezpos/pos-core";
import type { QuickKey } from "../../platform/quickKeys";
import type { BasketMenu } from "@ezpos/pos-core";
import { isStorageError } from "../../platform/storageError";
import type { Slot } from "../../platform/allowances";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Draft } from "../../platform/basketDraft";
import { waitingOn } from "../RegisterRecovery";
import { AppState, Keyboard, ScrollView, useWindowDimensions } from "react-native";
import { useCameraPermissions } from "expo-camera";
import { DeviceAccessDenied } from "@ezpos/pos-core";
import type { Reader, Overview } from "../../platform/client";
import { type Customer, type CustomerDetails, repeatItem, type Variant, type Pending, type Row, type Receipt, type Quote, type Shift, type Status, hasTracking, scannedUnit } from "../../platform/cash";
import type { DeliveryZone, SaleExtras } from "../../platform/cash";

export type RegisterProps = {
  api: NonNullable<Reader["register"]>;
  summary: Overview;
  bn: boolean;
  changeLanguage: () => void;
  refresh: () => void;
  onLeave: () => void;
  permissionDialog: (active: boolean) => void;
};

type Page =
  | "draft"
  | "desk"
  | "office"
  | "stock"
  | "trade"
  | "actions"
  | "counter"
  | "start"
  | "sell"
  | "cart"
  | "baskets"
  | "tracking"
  | "editBasket"
  | "delivery"
  | "offers"
  | "quantity"
  | "receipts"
  | "customers"
  | "customerDetails"
  | "quick"
  | "cash"
  | "receipt"
  | "close"
  | "closed"
  | "recover"
  | "offline"
  | "dashboard";
const money = (n: number) => Number(n).toFixed(2);

export function useRegister({
  api,
  summary,
  bn,
  changeLanguage,
  refresh,
  onLeave,
  permissionDialog,
}: RegisterProps) {
  const t = (en: string, bangla: string) => (bn ? bangla : en);
  const wide = useWindowDimensions().width >= 720;
  const scroll = useRef<ScrollView>(null);
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [page, setPage] = useState<Page>("start");
  const [counter, setCounter] = useState<ReturnType<typeof api.counter.read>>(
    {},
  );
  const [slots, setSlots] = useState<Slot[]>([]);
  const [activity, setActivity] = useState<ReturnType<typeof waitingOn>>();
  const { items, setItems, more, setMore, text, setText, last, stockChecked, setStockChecked, search } = useCatalog(api, t, setError);
  const [draft, setDraft] = useState<Draft>();
  const draftShift = useRef<number | undefined>(undefined);
  const [draftStatus, setDraftStatus] = useState<"saved" | "unsupported" | "failed">();
  const [syncMessage, setSyncMessage] = useState("");
  const outstanding = slots.filter(
    (s) => s.state !== "confirmed" && s.state !== "ready",
  ).length;
  const [state, setState] = useState<Status>();
  const [drawer, setDrawer] = useState<number>();
  const [value, setValue] = useState("");
  const [rows, setRows] = useState<Row[]>([]);
  const [pricing,setPricing]=useState<BasketPricing>({});
  const [offers,setOffers]=useState<BundleOffer[]>([]);
  const [extras,setExtras]=useState<SaleExtras>({});
  const [zones,setZones]=useState<DeliveryZone[]>([]);
  const hasExtras=!!(extras.delivery || extras.charges?.length);
  const specialLines=rows.some(r=>r.soldByWeight || r.priceOverride || !Number.isInteger(r.quantity));
  const adjusted=hasExtras || specialLines || !!(pricing.discount || pricing.couponCode || rows.some(r=>r.discount));
  const discountLabel=(d:BasketDiscount)=>d.value+(d.type==="percentage"?"%":" "+summary.currency);
  useEffect(()=>{
    setQuote(undefined);
    if (!rows.length) {setPricing({});setExtras({});}
  },[rows]);
  const [basketMenu, setBasketMenu] = useState<BasketMenu>();
  const [selection,setSelection] = useState<{
    product:Variant; kind:"batch"|"serial"; first:Awaited<ReturnType<typeof api.tracking>>;
    original?:Row; fromCart:boolean;
  }>();
  const tracked=rows.some(hasTracking);
  function pick(product:Variant) {
    const kind=product.tracking;
    if(kind!=="serial" && kind!=="batch")return;
    void run(async()=>{
      const seen=rows.find(r=>r.variantId===product.id);
      const unit=scannedUnit(product);
      if(product.scan && (!unit || (seen && (seen.unit.id!==unit.id || seen.unit.factor!==unit.factor))))
        throw Error(t("Review the scanned selling unit.","স্ক্যান করা বিক্রয় একক যাচাই করুন।"));
      const first=await api.tracking(product.id,kind,"",0);
      setSelection({product:state?.advanced?product:{...product,packs:[]},kind,first,original:rows.find(r=>r.variantId===product.id),fromCart:page==="cart"});
      go("tracking");
    });
  }
  const [editing, setEditing] = useState<Row>();
  const [recent, setRecent] = useState<Receipt[]>([]);
  const [quick,setQuick]=useState<QuickKey[]>([]);
  const [customer, setCustomer] = useState<Customer | null>(null);
  function chooseBuyer(next:Customer|null){
    if(next?.id!==customer?.id) setExtras(old=>old.charges?{charges:old.charges}:{});
    setCustomer(next);
  }
  const [details, setDetails] = useState<CustomerDetails>();
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [name, setName] = useState("");
  const [quote, setQuote] = useState<Quote>();
  const [pending, setPending] = useState<Pending | null>(null);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [closed, setClosed] =
    useState<Pick<Shift, "countedCash" | "difference">>();
  const [history, setHistory] = useState<
    ReturnType<typeof api.operations.read>
  >({});
  const [permission, ask] = useCameraPermissions();
  const camera = useRef(false);
  const [scanning, setScanning] = useState(false);
  const shift = state?.shift;
  const [drawerShift, setDrawerShift] = useState<number>();
  const mounted = useRef(false);
  const autoDrawer = !!shift && drawerShift === shift.id && !!state?.hardware?.drawer && !api.disconnected;
  useEffect(() => { setDrawerShift(undefined); }, [api, shift?.id, state?.hardware?.drawer]);
  const closingBlocked = !!(state?.blockers?.payments || state?.blockers?.offline ||
    slots.some(slot=>slot.state!=="confirmed") || (activity && Object.values(activity).some(Boolean)));
  // Persist immediately after an edit. Never infer a new draft from switching
  // pages or a pending journal changing state after its submission.
  useLayoutEffect(()=>{
    if (!shift || draftShift.current !== shift.id) return;
    try {
      const saved=api.draft.save(shift.id,rows,!customer && !hasExtras &&
        !pricing.discount && !pricing.couponCode,shift.closeWindow);
      setDraftStatus(saved?"saved":rows.length?"unsupported":undefined);
    } catch {
      setDraftStatus("failed");
    }
  }, [api,shift?.id,rows,customer,hasExtras,pricing]);
  const change = quote
    ? Math.round(Number(value) * 100) - Math.round(quote.total * 100)
    : 0;

  function stop() {
    camera.current = false;
    setScanning(false);
  }
  function go(next: Page) {
    if(next!=="customerDetails") setDetails(undefined);
    stop();
    Keyboard.dismiss();
    setError("");
    setPage(next);
    setValue("");
    scroll.current?.scrollTo({ y: 0, animated: false });
  }
  async function run(work: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    Keyboard.dismiss();
    try {
      await work();
    } catch (e) {
      try {
        const waiting = api.pending();
        if (waiting) {
          setPending(waiting);
          go("recover");
        } else if (e instanceof Rejected && e.shortage && (page === "cart" || page === "cash")) {
          const {variantId, available} = e.shortage;
          const product = rows.find(row => row.variantId === variantId)?.name ?? t("Item", "পণ্য");
          setQuote(undefined);
          go("cart");
          setError(available === 0
            ? t(product+" is out of stock. Remove it before payment.", product+" স্টকে নেই। পরিশোধের আগে পণ্যটি সরান।")
            : t(product+" has "+available+" base units left. Reduce the quantity.", product+" অবশিষ্ট "+available+" বেস ইউনিট। পরিমাণ কমান।"));
          setStockChecked(undefined);
          const previous=last.current;
          if (!previous.scan && !previous.paged) {
            const fresh=await api.catalog(previous.q,false).catch(()=>undefined);
            if (fresh && mounted.current && previous===last.current) {
              setItems(fresh.items);
              setMore(fresh.more);
              setStockChecked(Date.now());
            }
          }
          return;
        } else if (api.office.read().pending) {
          go("office");
        } else if (api.stock.read().pending) {
          go("stock");
        } else if (api.trade.read().pending) {
          go("trade");
        } else if (api.operations.read().pending) {
          go("actions");
        } else if (page === "recover") {
          setPending(null);
          go("start");
          setState(undefined);
        }
      } catch {
        go("start");
        setState(undefined);
      }
      setError(
        e instanceof DeviceAccessDenied
          ? t(
              "Sign in again on the original till.",
              "আগের কাউন্টারে আবার প্রবেশ করুন।",
            )
          : isStorageError(e)
            ? t(
                "Storage error. Check saved receipts before taking cash again. Do not clear app data.",
                "স্টোরেজ সমস্যা। আবার টাকা নেওয়ার আগে সংরক্ষিত রসিদ দেখুন। অ্যাপের ডেটা মুছবেন না।",
              )
          : e instanceof Error
            ? e.message
            : t(
                "Check connection and device storage.",
                "সংযোগ ও ফোনের জায়গা পরীক্ষা করুন।",
              ),
      );
      scroll.current?.scrollTo({ y: 0 });
    } finally {
      setBusy(false);
      try {
        setActivity(waitingOn(api));
        setHistory(api.operations.read());
        setCounter(api.counter.read());
        setSlots(api.slots());
      } catch {
        setError("Check local storage before continuing.");
      }
      lock.current = false;
    }
  }
  async function sync() {
    try {
      await api.sync();
      setStockChecked(undefined);
      setSyncMessage(t("Queue checked", "সিঙ্ক সম্পন্ন"));
    } catch (e) {
      setSyncMessage(
        isStorageError(e)
          ? t(
              "Sync interrupted. Check device storage and retry sync. Do not collect cash again.",
              "সিঙ্ক বন্ধ হয়েছে। ফোনের স্টোরেজ দেখে আবার সিঙ্ক করুন। আবার টাকা নেবেন না।",
            )
          : e instanceof Error
          ? e.message
          : t("Reconnect to check receipts.", "রসিদ যাচাই করতে সংযোগ করুন।"),
      );
    } finally {
      setSlots(api.slots());
    }
  }
  async function load(fromCounter = false) {
    const p = api.pending();
    setPending(p);
    if (p) {
      go("recover");
      return;
    }
    if (api.office.read().pending) {
      go("office");
      return;
    }
    if (api.stock.read().pending) {
      go("stock");
      return;
    }
    if (api.trade.read().pending) {
      go("trade");
      return;
    }
    if (api.operations.read().pending) {
      go("actions");
      return;
    }
    setReceipt(api.last());
    setRecent([]);
    const saved = api.slots();
    setSlots(saved);
    if (
      saved.some((slot) => slot.state !== "ready" && slot.state !== "confirmed")
    )
      await sync();
    if (api.disconnected) {
      go("offline");
      return;
    }
    const status = await api.current();
    setState(status);
    const assistant = api.counter.read();
    const resumeCounter = !!(assistant.pending || (assistant.link && !fromCounter));
    if (status.shift) {
      if (!resumeCounter && draftShift.current !== status.shift.id) {
        const old = api.draft.load(status.shift.id,status.shift.closeWindow);
        if (old) {
          // Till access alone does not grant product visibility. Recheck the
          // live catalog and shift before exposing even unpaid item names.
          await api.catalog("", false);
          const current = await api.current();
          if (current.shift?.id !== status.shift.id || current.shift.closeWindow !== status.shift.closeWindow ||
              api.draft.load(status.shift.id,status.shift.closeWindow)?.savedAt !== old.savedAt)
            throw Error(t("Reload this register.","রেজিস্টার পুনরায় খুলুন।"));
          setState(current);
          setDraft(old);
          go("draft");
          return;
        }
        draftShift.current = status.shift.id;
      }
      go(resumeCounter ? "counter" : "sell");
      if (!resumeCounter) await search("");
    } else {
      draftShift.current = undefined;
      setDrawer(status.drawers.length === 1 ? status.drawers[0].id : undefined);
      go(resumeCounter ? "counter" : "start");
    }
  }
  useEffect(() => {
    mounted.current = true;
    void run(load);
    return () => {
      mounted.current = false;
      camera.current = false;
    };
  }, []);
  function confirmed(r: Receipt) {
    setStockChecked(undefined);
    setRecent([]);
    setReceipt(r);
    setPending(null);
    setRows([]);
    setCustomer(null);
    setName("");
    setText("");
    setQuote(undefined);
    go("receipt");
  }
  useEffect(() => {
    if (!outstanding) return;
    // Keep the retry clock independent of basket activity. Skip a busy tick
    // instead of postponing recovery for another 15 seconds on every tap.
    const timer = setInterval(() => {
      if (lock.current || AppState.currentState !== "active") return;
      void sync().catch(() => setSyncMessage("Check local storage."));
    }, 15000);
    return () => clearInterval(timer);
  }, [outstanding, api]);
  useEffect(() => {
    if (page !== "sell" || !shift || busy || scanning || rows.length || outstanding ||
        api.disconnected || !idleCatalog(last.current,text)) return;
    let active = true, fetching = false;
    const refresh = async () => {
      if (fetching || lock.current || AppState.currentState !== "active") return;
      fetching = true;
      const request = last.current;
      try {
        const fresh = await api.catalog(request.q,false);
        if (!active || request !== last.current || lock.current) return;
        setItems(fresh.items);
        setMore(fresh.more);
        setStockChecked(Date.now());
      } catch {
        if (active && request === last.current) setStockChecked(undefined);
      } finally { fetching = false; }
    };
    const timer=setInterval(refresh,20000);
    return () => {active=false;clearInterval(timer);};
  }, [page, shift, busy, scanning, rows.length, outstanding, api, text, last, setItems, setMore, setStockChecked]);
  async function scan() {
    if (!permission?.granted) {
      permissionDialog(true);
      try {
        if (!(await ask()).granted) {
          setError(
            t(
              "Camera permission denied. Search by name or barcode.",
              "ক্যামেরার অনুমতি নেই। নাম বা বারকোড লিখুন।",
            ),
          );
          return;
        }
      } finally {
        permissionDialog(false);
      }
    }
    camera.current = true;
    setScanning(true);
  }
  function finishEdit(quantity?: number) {
    if (editing && quantity != null) {
      setRows(old=>old.map(r=>r===editing ? {...r,quantity} : r));
      setQuote(undefined);
    }
    setEditing(undefined);
    go(wide ? "sell" : "cart");
  }
  function viewCustomer(before?:number) {
    if (!customer || !shift) return;
    void run(async()=>{
      go("cart");
      const result=await api.customerDetails(customer.id,shift.id,before);
      setDetails(result);
      go("customerDetails");
    });
  }
  function buyAgain(variantId:number) {
    if (!customer || !shift) return;
    void run(async()=>{
      go("cart");
      const v=await api.repeatProduct(customer.id,shift.id,variantId);
      if(v.id!==variantId) throw Error(t("Refresh purchases.","কেনাকাটার তালিকা হালনাগাদ করুন।"));
      if(v.tracking==="batch"){
        const original=rows.find(r=>r.variantId===v.id);
        if((original && !original.batchId) || (!original && rows.length>=100))
          throw Error(t("Review the basket first.","আগে ঝুড়ি যাচাই করুন।"));
        const first=await api.tracking(v.id,"batch","",0);
        setSelection({product:v,kind:"batch",first,original,fromCart:true});
        go("tracking");
        return;
      }
      const updated=repeatItem(rows,variantId,v);
      if(!updated) throw Error(t("Check basket limits before adding this item.","পণ্য যোগ করার আগে ঝুড়ির সীমা দেখুন।"));
      setRows(updated);
      setQuote(undefined);
    });
  }
  const showQuick=!!(shift && !api.disconnected && state?.quickKeys);

  return {
    api, summary, bn, changeLanguage, refresh, onLeave, permissionDialog, t, wide, scroll, lock,
    busy, error, setError, page, counter, slots, setSlots, activity, items, setItems, more,
    setMore, text, setText, last, stockChecked, setStockChecked, search, draft, setDraft,
    draftShift, draftStatus, syncMessage, setSyncMessage, outstanding, state, setState, drawer,
    setDrawer, value, setValue, rows, setRows, pricing, setPricing, offers, setOffers, extras,
    setExtras, zones, setZones, hasExtras, specialLines, adjusted, discountLabel, basketMenu,
    setBasketMenu, selection, setSelection, tracked, pick, editing, setEditing, recent,
    setRecent, quick, setQuick, customer, setCustomer, chooseBuyer, details, customers,
    setCustomers, name, setName, quote, setQuote, pending, receipt, setReceipt, closed,
    setClosed, history, camera, scanning, shift, closingBlocked, change, stop, go, run, sync,
    load, confirmed, scan, finishEdit, viewCustomer, buyAgain, showQuick, money, autoDrawer, setDrawerShift, mounted,
  };
}

export type RegisterModel = ReturnType<typeof useRegister>;
