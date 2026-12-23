import { BasketEditor } from "./BasketEditor";
import type { BasketPricing, BundleOffer, BasketDiscount } from "@ezpos/pos-core";
import { QuickProducts } from "./QuickProducts";
import type { QuickKey } from "../platform/quickKeys";
import { CustomerPanel } from "./CustomerPanel";
import { Allowances } from "./Allowances";
import { Baskets } from "./Baskets";
import { Tracking } from "./Tracking";
import type { BasketMenu } from "@ezpos/pos-core";
import { isStorageError } from "../platform/storageError";
import { Pad } from "./Pad";
import type { Slot } from "../platform/allowances";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Draft } from "../platform/basketDraft";
import { ShiftCount } from "./ShiftCount";
import { PendingSummary, StockRefresh, waitingOn } from "./RegisterRecovery";
import {
  ActivityIndicator,
  Alert,
  Keyboard,
  ScrollView,
  Share,
  Text,
  View,
  useWindowDimensions,
} from "react-native";
import { CameraView, useCameraPermissions } from "expo-camera";
import { DeviceAccessDenied } from "@ezpos/pos-core";
import type { Reader, Overview } from "../platform/client";
import {
  type Customer,
  type CustomerDetails,
  repeatItem,
  completeBundle,
  type Variant,
  type Pending,
  type Row,
  type Receipt,
  type Quote,
  type Shift,
  type Status,
  adjust,
  basketQuantity,
  hasTracking,
  trackingLabel,
  scannedUnit, addScanned,
  canAdd,
  amount,
  receiptText,
} from "../platform/cash";
import { ui, Button, Field, teal } from "./ui";
import { Office } from "./Office";
import { Stock } from "./Stock";
import { Trade } from "./Trade";
import { RegisterActions } from "./RegisterActions";
import { PhoneScanner } from "./PhoneScanner";
import { Delivery } from "./Delivery";
import type { DeliveryZone, SaleExtras } from "../platform/cash";
import { OverviewPanel } from "./Overview";

type Props = {
  api: NonNullable<Reader["register"]>;
  summary: Overview;
  bn: boolean;
  changeLanguage: () => void;
  refresh: () => void;
  onLeave: () => void;
  permissionDialog: (active: boolean) => void;
};
import { RegisterDesk } from "./RegisterDesk";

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

export default function Register({
  api,
  summary,
  bn,
  changeLanguage,
  refresh,
  onLeave,
  permissionDialog,
}: Props) {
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
  const [stockChecked, setStockChecked] = useState<number>();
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
  const [items, setItems] = useState<Variant[]>([]);
  const [quick,setQuick]=useState<QuickKey[]>([]);
  const [more, setMore] = useState(false);
  const [text, setText] = useState("");
  const last = useRef({ q: "", scan: false });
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
  async function search(q: string, scan = false, after = 0) {
    if (!after) {
      setStockChecked(undefined);
      setItems([]);
      setMore(false);
    }
    const result = await api.catalog(q, scan, after);
    if(scan && result.items.length && (result.more || result.items.length!==1 || !scannedUnit(result.items[0])))
      throw Error(t("Check the barcode and unit.","বারকোড ও একক যাচাই করুন।"));
    last.current = { q, scan };
    if (!after) setStockChecked(Date.now());
    setMore(result.more);
    setItems((old) => (after ? [...old, ...result.items] : result.items));
    if (!result.items.length)
      setError(t("No matching item.", "পণ্য পাওয়া যায়নি।"));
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
    void run(load);
    return () => {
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
    const timer = setInterval(() => {
      if (lock.current) return;
      void sync().catch(() => setSyncMessage("Check local storage."));
    }, 15000);
    return () => clearInterval(timer);
  }, [outstanding, api]);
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
  const button = (
    title: string,
    action: () => void,
    quiet = false,
    disabled = false,
  ) => (
    <Button
      title={title}
      onPress={action}
      quiet={quiet}
      disabled={busy || disabled}
    />
  );
  const scannerPanel=(onRead:(value:string)=>Promise<void>)=>scanning ? (
        <>
          <CameraView
            style={{ height: 210 }}
            onMountError={() => {
              stop();
              setError(t("Use search instead.", "নাম দিয়ে খুঁজুন।"));
            }}
            barcodeScannerSettings={{
              barcodeTypes: [
                "ean13",
                "ean8",
                "upc_a",
                "upc_e",
                "code128",
                "code39",
                "itf14",
                ...(page==="tracking"?["qr" as const,"datamatrix" as const]:[]),
              ],
            }}
            onBarcodeScanned={({ data }) => {
              if (!camera.current || lock.current) return;
              stop();
              void run(() => onRead(data));
            }}
          />
          {button(t("Cancel scan", "স্ক্যান বন্ধ"), stop, true)}
        </>
      ) : (
        button(t("Scan barcode", "বারকোড স্ক্যান"), () => run(scan), true)
      );
  const back = button(t("Back", "ফিরুন"), () => go("sell"), true);
  const offerButton = state?.pricing && shift && !api.disconnected ? button(
    t("Bundle offers","বান্ডেল অফার"),()=>run(async()=>{
      setOffers(await api.bundles(shift.id));
      go("offers");
    }),true) : null;
  const basketTools = (!(hasExtras || tracked || rows.some(r=>r.priceOverride)) || state?.advanced) && state?.baskets && !api.disconnected && shift ? button(
    t("Holds and quotations", "রাখা ঝুড়ি ও কোটেশন"), () => run(async () => {
      setBasketMenu(await api.baskets<BasketMenu>({ action: "menu", verified:true, ...(state?.advanced && {advanced:true,handoff:true,packs:true}) }));
      go("baskets");
    }), true, !!outstanding,
  ) : null;
  function finishEdit(quantity?: number) {
    if (editing && quantity != null) {
      setRows(old=>old.map(r=>r===editing ? {...r,quantity} : r));
      setQuote(undefined);
    }
    setEditing(undefined);
    go(wide ? "sell" : "cart");
  }
  const showQuick=!!(shift && !api.disconnected && state?.quickKeys);
  const catalog = (
    <View style={{ gap: 12 }}>
      <StockRefresh bn={bn} busy={busy} checked={stockChecked} refresh={()=>run(async()=>{
        const current=await api.current();
        if (!current.shift || current.shift.id!==shift?.id) throw Error(t("Reload this register.","রেজিস্টার পুনরায় খুলুন।"));
        setState(current);
        await search(text,last.current.scan && last.current.q===text);
      })}/>
      <View style={ui.row}>
        <View style={{ flex: 1 }}>
          <Field
            label={t("Product or barcode", "পণ্য বা বারকোড")}
            value={text}
            maxLength={120}
            onChangeText={setText}
            onSubmitEditing={() => run(() => search(text))}
            returnKeyType="search"
          />
        </View>
        {button(t("Search", "খুঁজুন"), () => run(() => search(text)))}
      </View>
      {showQuick && !scanning && button(t("Quick products","দ্রুত পণ্য"),()=>run(async()=>{
        setQuick(await api.quickKeys(shift!.id));
        go("quick");
      }),true)}
      {text.trim() && !scanning ? button(t("Check barcode","বারকোড যাচাই"),()=>run(()=>search(text,true)),true) : null}
      {scannerPanel(async data=>{ setText(data); await search(data,true); })}
      {rows.length >= 100 ? <Text style={ui.detail}>{t("Basket limit · 100 lines", "ঝুড়ির সীমা · ১০০টি লাইন")}</Text> : null}
      {items.map((v) => (
        <View key={v.id} style={ui.card}>
          <Text style={ui.heading}>{v.name}</Text>
          <Text style={ui.detail}>
            {v.sku || v.barcode || "#" + v.id} · {summary.currency}{" "}
            {money(v.price)} / {v.unit}
          </Text>
          {summary.inventory && v.onHand != null ? (
            <Text style={ui.label}>
              {t("On hand", "মজুত")} · {v.onHand} {v.unit}
            </Text>
          ) : null}
          <View style={ui.wrap}>
            {v.tracking==="batch" || v.tracking==="serial" ? button(
              v.tracking==="batch" ? t("Choose batch","ব্যাচ বাছুন") : t("Choose serials","সিরিয়াল বাছুন"),
              ()=>pick(v), false, rows.length>=100 && !rows.some(r=>r.variantId===v.id),
            ) : v.scan ? button(t("Add scanned","স্ক্যান করা পণ্য যোগ করুন")+" · "+v.scan.quantity+" "+
                scannedUnit(v)?.label+(v.scan.unitId?" × "+v.scan.factor:""),
              ()=>run(async()=>{
                setRows(addScanned(rows,v));
                setItems([]);
                setText("");
                setQuote(undefined);
                go("cart");
              }),false,!canAdd(rows,v.id,v.scan.unitId)) : [{ id: null, label: v.unit, factor: 1 }, ...v.packs].map(
              (unit) => (
                <Button
                  key={unit.id ?? "base"}
                  title={
                    "+ " + unit.label + (unit.id ? " × " + unit.factor : "")
                  }
                  disabled={busy || !canAdd(rows, v.id, unit.id)}
                  onPress={() =>
                    setRows((old) =>
                      adjust(
                        old,
                        {
                          variantId: v.id,
                          ...(v.soldByWeight && unit.id===null && {soldByWeight:true}),
                          name: v.name + " · " + (v.sku || "#" + v.id),
                          unit,
                        },
                        1,
                      ),
                    )
                  }
                />
              ),
            )}
          </View>
        </View>
      ))}
      {more
        ? button(
            t("Load more", "আরও দেখুন"),
            () =>
              run(() =>
                search(
                  last.current.q,
                  last.current.scan,
                  items[items.length - 1].id,
                ),
              ),
            true,
          )
        : null}
    </View>
  );
  const chooseCustomer = api.canChooseCustomer ? button(
    customer?.name ?? t("Walk-in · choose customer", "সাধারণ ক্রেতা · গ্রাহক বাছুন"),
    () => run(async () => {
      setName("");
      setCustomers(await api.customers(""));
      go("customers");
    }), true,
  ) : null;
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
  const cart = (
    <View style={{ gap: 12 }}>
      <Text style={ui.heading}>
        {t("Basket", "ঝুড়ি")} · {rows.length}
      </Text>
      {!!rows.length && draftStatus && draftStatus!=="failed" && <Text style={ui.detail}>
        {draftStatus==="saved" ? t("Unpaid draft saved on this register.","বকেয়া ঝুড়ি এই রেজিস্টারে সংরক্ষিত।") :
          t("Local draft unavailable for this basket. Use Hold before leaving.","এই ঝুড়ি ফোনে সংরক্ষণ করা যায় না। বের হওয়ার আগে হোল্ড করুন।")}
      </Text>}
      {rows.map((r) => (
        <View style={ui.card} key={r.variantId + ":" + r.unit.id}>
          <Text style={ui.label}>{r.name}</Text>
          {r.soldByWeight && <Text style={ui.detail}>{t("Sold by weight","ওজন অনুযায়ী বিক্রি")} · {r.unit.label}</Text>}
          {r.priceOverride && <Text style={ui.detail}>{t("Unit price","একক মূল্য")} · {money(r.priceOverride.unitPrice)} · {r.priceOverride.reason}</Text>}
          {r.discount && <Text style={ui.detail}>{t("Line discount","পণ্যের ছাড়")} · {discountLabel(r.discount)}</Text>}
          {hasTracking(r) ? <>
            <Text style={ui.detail}>{trackingLabel(r)}</Text>
            {button(r.quantity+" "+r.unit.label+" · "+t("Edit selection","নির্বাচন বদলান"),()=>pick({
              id:r.variantId,name:r.name,sku:null,barcode:null,price:0,packs:r.unit.id?[r.unit]:[],unit:r.unit.id?t("pieces","পিস"):r.unit.label,
              tracking:r.batchId?"batch":"serial",
            }),true)}
          </> : <View style={ui.row}>
            {button("−", () => setRows((old) => adjust(old, r, -1)), true)}
            <View style={{ flex: 1 }}>
              {button(r.quantity + " " + r.unit.label + " · " + t("Edit", "বদলান"), () => {
                setEditing(r);
                go("quantity");
                setValue(String(r.quantity));
              }, true)}
            </View>
            {button("+", () => setRows((old) => adjust(old, r, 1)), true, r.quantity >= 99999)}
          </View>}
        </View>
      ))}
      {pricing.discount && <Text style={ui.label}>{t("Basket discount","ঝুড়ির ছাড়")} · {discountLabel(pricing.discount)}</Text>}
      {pricing.couponCode && <Text style={ui.label}>{t("Coupon","কুপন")} · {pricing.couponCode}</Text>}
      {state?.pricing && !api.disconnected && rows.length>0 && button(t("Edit basket","ঝুড়ি সম্পাদনা"),()=>go("editBasket"),true)}
      {offerButton}
      {chooseCustomer}
      {state?.delivery && shift && !api.disconnected && !!rows.length &&
        button(t("Delivery and charges","ডেলিভারি ও চার্জ"),()=>run(async()=>{
          setZones(await api.zones(shift.id));
          go("delivery");
        }),true)}
      {extras.delivery && <Text style={ui.label}>{t("Delivery","ডেলিভারি")} · {zones.find(z=>z.id===extras.delivery?.zoneId)?.name} · {extras.delivery.name}</Text>}
      {extras.charges?.map((c,i)=><Text key={i} style={ui.label}>{c.label} · {money(c.amount)}</Text>)}
      {hasExtras && <Text style={ui.detail}>{t("Review delivery and charges before payment.","পেমেন্টের আগে ডেলিভারি ও চার্জ যাচাই করুন।")}</Text>}
      {customer && state?.customerLookup && shift && !api.disconnected &&
        button(t("Balances and Buy again","ব্যালেন্স ও আবার কিনুন"),()=>viewCustomer(),true)}
      {button(
        t("Get server quote", "দাম যাচাই"),
        () =>
          run(async () => {
            const q = await api.quote(shift!.id, customer?.id ?? null, rows, pricing, extras);
            setQuote(q);
            go("cash");
          }),
        false,
        !rows.length,
      )}
      {rows.length || page === "cart" ? basketTools : null}
      {!adjusted && !tracked && state?.handoff &&
      rows.length > 0 &&
      !customer &&
      !counter.link &&
      !counter.pending
        ? button(
            t("Send to Windows counter", "উইন্ডোজ কাউন্টারে পাঠান"),
            () =>
              run(async () => {
                try {
                  await api.counter.hold(rows);
                } catch (error) {
                  if (api.counter.read().pending) {
                    setRows([]);
                    go("counter");
                  }
                  throw error;
                }
                setRows([]);
                go("counter");
              }),
            true,
          )
        : null}
      {!adjusted && !tracked && state?.offline &&
      !slots.some((slot) => slot.state === "request") &&
      rows.length > 0 &&
      !customer &&
      rows.every((r) => r.unit.id === null)
        ? button(
            t("Reserve one offline basket", "অফলাইনের জন্য একটি ঝুড়ি বরাদ্দ"),
            () =>
              run(async () => {
                try {
                  await api.reserve(shift!.id, rows);
                } catch (error) {
                  if (api.slots().some((slot) => slot.state === "request")) {
                    setRows([]);
                    go("offline");
                  }
                  throw error;
                }
                setRows([]);
                go("offline");
              }),
            true,
          )
        : null}
      {rows.length ? button(t("Clear basket", "ঝুড়ি খালি করুন"), () =>
        Alert.alert(t("Clear basket?", "ঝুড়ি খালি করবেন?"),
          t("Remove all items and the selected customer?", "সব পণ্য ও নির্বাচিত গ্রাহক মুছবেন?"), [
            { text: t("Cancel", "বাতিল"), style: "cancel" },
            { text: t("Clear", "মুছুন"), style: "destructive", onPress: () => {
              setRows([]);
              setQuote(undefined);
              setCustomer(null);
              setName("");
              go("sell");
            } },
          ]), true) : null}
      {page === "cart" ? back : null}
    </View>
  );
  return (
    <View style={{ flex: 1 }}>
      <ScrollView
        ref={scroll}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={[
          ui.content,
          { maxWidth: 1060, padding: 16, gap: 12 },
        ]}
      >
        <View style={ui.row}>
          <View style={{ flex: 1 }}>
            <Text style={ui.heading}>
              {summary.branch} · #{api.terminalId}
            </Text>
            <Text style={ui.detail}>{summary.business}</Text>
          </View>
          {button(bn ? "EN" : "বাংলা", changeLanguage, true)}
        </View>
        {busy ? <ActivityIndicator color={teal} /> : null}
        {draftStatus==="failed" && <Text style={ui.error} accessibilityLiveRegion="assertive">{t(
          "Draft storage error. Previous edits may remain. Review receipts and storage before continuing.",
          "খসড়া সংরক্ষণে সমস্যা। আগের তথ্য থাকতে পারে। চালিয়ে যাওয়ার আগে রসিদ ও স্টোরেজ দেখুন।")}</Text>}
        {page!=="closed" && <PendingSummary bn={bn} activity={activity} slots={slots} blockers={state?.blockers}/>}
        {page==="draft" && draft && shift && <View style={ui.card}>
          <Text style={ui.heading}>{t("Unpaid basket found","অপরিশোধিত ঝুড়ি পাওয়া গেছে")}</Text>
          <Text style={ui.detail}>{new Date(draft.savedAt).toLocaleString()}</Text>
          {draft.rows.map(r=><Text key={r.variantId} style={ui.label}>{r.name} · {r.quantity} {r.unit.label}</Text>)}
          <Text style={ui.detail}>{t(
            "Check receipts before restoring. This draft has no payment, reservation or price guarantee.",
            "ফেরানোর আগে রসিদ দেখুন। এই খসড়ার জন্য পেমেন্ট, মজুত বা মূল্য নিশ্চিত হয়নি।")}</Text>
          {button(t("Restore unpaid basket","অপরিশোধিত ঝুড়ি ফেরান"),()=>run(async()=>{
            await search("");
            const status = await api.current();
            if(status.shift?.id!==shift.id || status.shift.closeWindow!==shift.closeWindow ||
              api.pending() || api.trade.read().pending ||
              api.draft.load(shift.id,shift.closeWindow)?.savedAt!==draft.savedAt) throw Error(t("Reload this register.","রেজিস্টার পুনরায় খুলুন।"));
            setState(status);
            draftShift.current=shift.id;
            setDraft(undefined);
            setRows(draft.rows);
            go("cart");
          }))}
          {button(t("Discard unpaid draft","খসড়া মুছুন"),()=>Alert.alert(t("Discard unpaid draft?","খসড়া মুছবেন?"),
            t("Only the saved local basket will be removed.","শুধু ফোনে রাখা ঝুড়িটি মুছবে।"),[
              {text:t("Cancel","বাতিল"),style:"cancel"},
              {text:t("Discard","মুছুন"),style:"destructive",onPress:()=>run(async()=>{
                api.draft.clear();setDraft(undefined);await load();
              })},
            ]),true)}
        </View>}
        {error ? (
          <View style={ui.card}>
            <Text style={ui.error}>{error}</Text>
            {page === "recover"
              ? null
              : button(
                  t("Reload register", "রেজিস্টার পুনরায় খুলুন"),
                  refresh,
                  true,
                )}
            {page === "start" || page === "recover"
              ? button(t("Sign out", "সাইন আউট"), onLeave, true)
              : null}
          </View>
        ) : null}
        {page === "sell" && !rows.length ? basketTools : null}
        {page==="sell" && !wide && !rows.length ? offerButton : null}
        {page==="delivery" && <Delivery initial={extras} zones={zones} bn={bn}
          save={value=>{setExtras(value);setQuote(undefined);go("cart");}} cancel={()=>go("cart")}/>}
        {page==="editBasket" && <BasketEditor rows={rows} pricing={pricing} bn={bn} allowed={!!state?.manualDiscount} canOverride={!!state?.priceOverride}
          apply={(next,changes)=>{setRows(next);setPricing(changes);go("cart");}}
          cancel={()=>go("cart")}/>}
        {page==="quick" && showQuick && <QuickProducts initial={quick} busy={busy} bn={bn} run={run}
          back={()=>go("sell")} search={(q,after)=>api.catalog(q,false,after)}
          save={tiles=>run(async()=>{
            setQuick(await api.quickKeys(shift!.id,tiles));
            go("sell");
          })}
          pick={id=>run(async()=>{
            const product=await api.quickItem(shift!.id,id);
            if(product.id!==id) throw Error(t("Refresh speed keys.","দ্রুত পণ্য হালনাগাদ করুন।"));
            setText(product.sku || product.name);setItems([product]);setMore(false);
            go("sell");
          })}/>}
        {page==="offers" && <>
          <Text style={ui.heading}>{t("Bundle offers","বান্ডেল অফার")}</Text>
          <Text style={ui.detail}>{offers.length?t("Add only the missing units. The server confirms savings at checkout.","শুধু বাকি পণ্য যোগ করুন। পেমেন্টের আগে ছাড় যাচাই করুন।"):
            t("No available bundles at this branch.","এই শাখায় কোনো বান্ডেল নেই।")}</Text>
          {offers.map(offer=><View key={offer.id} style={ui.card}>
            <Text style={ui.label}>{offer.name}
              {typeof offer.rule?.bundlePrice==="number"?" · "+summary.currency+" "+money(offer.rule.bundlePrice):""}</Text>
            {offer.components.map(c=><Text key={c.variantId} style={ui.detail}>{c.productName} · {c.sku} × {c.quantity} {c.unit}</Text>)}
            {button(t("Add missing items","বাকি পণ্য যোগ করুন"),()=>run(async()=>{
              const next=completeBundle(rows,offer);
              if(next===rows) throw Error(t("All items already in basket.","সব পণ্য ঝুড়িতে আছে।"));
              setRows(next);
              go("cart");
            }))}
          </View>)}
          {button(t("Back","ফিরুন"),()=>go(rows.length?"cart":"sell"),true)}
        </>}
        {page==="sell" && !wide && !rows.length && state?.customerLookup && !api.disconnected &&
          (customer ? button(customer.name+" · "+t("View basket","ঝুড়ি দেখুন"),()=>go("cart"),true) : chooseCustomer)}
        {page==="tracking" && selection && <Tracking scannerPanel={scannerPanel} product={selection.product} first={selection.first}
          original={selection.original} bn={bn} busy={busy} run={run}
          search={(q,after)=>api.tracking(selection.product.id,selection.kind,q,after)}
          done={row=>{
            if(row!==undefined){
              setRows(old=>{
                const rest=old.filter(r=>r.variantId!==selection.product.id);
                const oldLine=selection.original;
                const sameUnit=oldLine?.unit.id===row?.unit.id && oldLine?.unit.factor===row?.unit.factor;
                return row?[...rest,{...row,...(sameUnit && oldLine?.discount && {discount:oldLine.discount}),
                  ...(sameUnit && oldLine?.priceOverride && {priceOverride:oldLine.priceOverride})}]:rest;
              });
              setQuote(undefined);
            }
            setSelection(undefined);
            go(selection.fromCart?"cart":"sell");
          }}/>}
        {page === "baskets" && basketMenu ? (
          <Baskets extras={extras} advanced={!!state?.advanced} pricing={pricing} initial={basketMenu} request={api.baskets} bn={bn} rows={rows}
            customer={customer} currency={summary.currency} run={run} busy={busy}
            finish={(next,paid,restored) => {
              if (paid) {
                setText("");
                setItems([]);
                go("sell");
                void search("").catch(()=>setError(t("Refresh stock before continuing.","আগে মজুত হালনাগাদ করুন।")));
                return;
              }
              if (next) {
                const {customer:buyer,delivery,charges,...discounts}=restored??{};
                setExtras({...(delivery && {delivery:{...delivery,instructions:delivery.instructions??""}}),...(charges && {charges})});
                setPricing(discounts);
                setCustomer(buyer??null);
                setName("");
                setQuote(undefined);
                setRows(next);
              }
              go((next ?? rows).length && !wide ? "cart" : "sell");
            }} />
        ) : null}
        {receipt && !rows.length && (page === "start" || page === "sell")
          ? button(t("Recent cash receipts", "সাম্প্রতিক নগদ রসিদ"), () =>
              run(async () => {
                setRecent(api.recent());
                go("receipts");
              }), true)
          : null}
        {page==="desk" && <RegisterDesk api={api.desk} bn={bn} total={quote && !quote.reviewRequired ? quote.total : 0}
          back={()=>go(quote && rows.length?"cash":"sell")}/>}
        {page==="sell" && state?.deskTools && !api.disconnected
          ? button(t("Requests and displays","অনুরোধ ও ডিসপ্লে"),()=>go("desk"),true):null}
        {page==="office"&&<Office api={api.office} bn={bn} back={()=>run(load)}/>}
        {(page==="sell"||page==="start")&&state?.officeTools&&!rows.length&&!api.disconnected?
          button(t("Reports and orders","রিপোর্ট ও অর্ডার"),()=>go("office"),true):null}
        {page==="stock"&&<Stock api={api.stock} bn={bn} permissionDialog={permissionDialog} back={()=>run(load)}/>}
        {(page==="sell"||page==="start")&&state?.stockTools&&!rows.length&&!api.disconnected&&!slots.some(s=>s.state!=="confirmed")?
          button(t("Stock and purchases","মজুত ও ক্রয়"),()=>go("stock"),true):null}
        {page === "trade" && (
          <Trade
            api={api.trade}
            lineNames={rows.map(r=>r.name)}
            reviewRequired={!!quote?.reviewRequired}
            customerName={customer?.name}
            bn={bn}
            busy={busy}
            run={run}
            basket={{
              shiftId: shift?.id ?? 0,
              customerId: customer?.id ?? null,
                total: quote?.total ?? 0,
                ...(extras.delivery && quote?.deliveryFee!=null && {delivery:{...extras.delivery,quotedFee:quote.deliveryFee}}),
                ...(quote?.charges?.length && {charges:quote.charges}),
                ...pricing,
              items: rows.map((r) => ({
                variantId: r.variantId,
                quantity: r.quantity,
                  uomConversionId: r.unit.id,
                  ...(r.unit.id && hasTracking(r) && {trackedPackSize:r.unit.factor}),
                  ...(r.batchId && {batchId:r.batchId}),
                  ...(r.batchScan && {batchScan:r.batchScan}),
                  ...(r.serialNumbers?.length && {serialNumbers:r.serialNumbers}),
                  ...(r.discount && {discount:r.discount}),
                  ...(r.priceOverride && {priceOverride:r.priceOverride}),
              })),
            }}
            done={() => {
              setStockChecked(undefined);
              setRows([]);
              setCustomer(null);
              setQuote(undefined);
              setName("");
              setText("");
            }}
            back={() => (rows.length && quote ? go("cash") : run(load))}
          />
        )}
        {page === "sell" && state?.trade && !rows.length
          ? button(
              t("Returns and voids", "ফেরত ও বাতিল"),
              () => go("trade"),
              true,
            )
          : null}
        {page === "actions" ? (
          <RegisterActions
            api={api.operations}
            history={history}
            run={run}
            bn={bn}
            busy={busy}
            back={() => run(load)}
          />
        ) : null}
        {page === "sell" && state?.registerOperations && !rows.length
          ? button(
              t("Cash and customers", "নগদ ও গ্রাহক"),
              () => go("actions"),
              true,
            )
          : null}
        {page === "counter" ? (
          <PhoneScanner
            state={counter}
            api={api.counter}
            busy={busy}
            bn={bn}
            enabled={!!state?.scanner}
            run={run}
            permissionDialog={permissionDialog}
            back={() => {
              void run(()=>load(true));
            }}
          />
        ) : null}
        {(page === "sell" || page === "start") &&
        !rows.length &&
        state &&
        (state.scanner || counter.pending || counter.link || counter.held)
          ? button(t("Phone baskets", "ফোনের ঝুড়ি"), () => go("counter"), true)
          : null}
        {(page === "sell" || page === "start") &&
        !rows.length &&
        (slots.length > 0 || (state?.offline && shift))
          ? button(
              t("Offline baskets", "অফলাইন ঝুড়ি") +
                " · " +
                outstanding +
                " " +
                t("pending", "বাকি"),
              () => go("offline"),
              true,
            )
          : null}
        {syncMessage && page === "offline" ? (
          <Text style={ui.detail}>{syncMessage}</Text>
        ) : null}
        {page === "offline" ? (
          <Allowances
            slots={slots}
            bn={bn}
            busy={busy}
            available={api.available}
            onSell={(key, cash) =>
              run(async () => {
                await api.offlineCash(key, cash);
                setSlots(api.slots());
                scroll.current?.scrollTo({ y: 0 });
                setSyncMessage("");
              })
            }
            onReturn={(key) =>
              run(async () => {
                api.surrender(key);
                await sync();
              })
            }
            onSync={() => run(sync)}
            back={() =>
              api.disconnected || !state
                ? refresh()
                : go(shift ? "sell" : "start")
            }
          />
        ) : null}
        {page === "recover" && pending ? (
          <View style={ui.card}>
            <Text style={ui.heading}>
              {t("Payment not confirmed", "পেমেন্ট নিশ্চিত হয়নি")}
            </Text>
            <Text selectable style={ui.detail}>
              {pending.key}
            </Text>
            <Text style={ui.heading}>
              {summary.currency} {money(pending.total)}
            </Text>
            <Text style={ui.detail}>
              {t(
                "Do not collect cash again. Check this payment on the original till.",
                "আবার টাকা নেবেন না। এই পেমেন্ট যাচাই করুন।",
              )}
            </Text>
            {button(t("Retry same payment", "একই পেমেন্ট যাচাই"), () =>
              run(async () => confirmed(await api.retry())),
            )}
          </View>
        ) : null}
        {page === "start" && state ? (
          <>
            <Text style={ui.title}>{t("Open shift", "শিফট খুলুন")}</Text>
            {state.drawers.map((d) => (
              <Button
                key={d.id}
                title={d.name}
                quiet={drawer !== d.id}
                onPress={() => setDrawer(d.id)}
              />
            ))}
            {!state.drawers.length ? (
              <Text style={ui.error}>
                {t("No available register here.", "খালি রেজিস্টার নেই।")}
              </Text>
            ) : (
              <ShiftCount key={drawer} bn={bn} busy={busy} disabled={!drawer}
                currency={summary.currency} enabled={!!state.denominationCounts} values={state.denominationValues}
                submit={(total,counts)=>run(async()=>{
                  await api.open(drawer!,total,counts);
                  await load();
                })}/>
            )}
            {button(t("Dashboard", "ড্যাশবোর্ড"), () => go("dashboard"), true)}
            {button(t("Sign out", "সাইন আউট"), onLeave, true)}
          </>
        ) : null}
        {page === "dashboard" ? (
          <>
            {button(t("Register", "রেজিস্টার"), () => go("start"), true)}
            <OverviewPanel data={summary} />
          </>
        ) : null}
        {page === "sell" ? (
          <>
            <View style={ui.row}>
              <Text style={[ui.label, { flex: 1 }]}>{shift?.registerName}</Text>
              {button(
                t("Close shift", "শিফট বন্ধ"),
                () =>
                  run(async () => {
                    const status = await api.current();
                    if (!status.shift || status.shift.id !== shift?.id)
                      throw Error("Refresh this register.");
                    setState(status);
                    go("close");
                  }),
                true,
                !!rows.length,
              )}
            </View>
            {wide ? (
              <View style={[ui.row, { alignItems: "flex-start", gap: 20 }]}>
                <View style={{ flex: 1.3 }}>{catalog}</View>
                <View style={{ flex: 1 }}>{cart}</View>
              </View>
            ) : (
              catalog
            )}
          </>
        ) : null}
        {page === "cart" ? cart : null}
        {page === "quantity" && editing ? (
          <>
            <Text style={ui.heading}>{editing.name}</Text>
            <Field label={t("Quantity", "পরিমাণ") + " · " + editing.unit.label}
              keyboardType={editing.soldByWeight?"decimal-pad":"number-pad"} selectTextOnFocus value={value} onChangeText={setValue} />
            <Text style={ui.detail}>{editing.soldByWeight?t("Weight · up to three decimals","ওজন · দশমিকের পর তিন ঘর পর্যন্ত"):t("Whole numbers from 1 to 99999", "১ থেকে ৯৯৯৯৯ পর্যন্ত পূর্ণ সংখ্যা")}</Text>
            {button(t("Update quantity", "পরিমাণ বদলান"), () => {
              const n = basketQuantity(value,editing.soldByWeight);
              if (n != null) finishEdit(n);
            }, false, basketQuantity(value,editing.soldByWeight) == null)}
            {button(t("Remove item", "পণ্য মুছুন"), () => finishEdit(0), true)}
            {button(t("Cancel", "বাতিল"), () => finishEdit(), true)}
          </>
        ) : null}
        {page==="customerDetails" && customer && details && <CustomerPanel
          customer={customer} data={details} currency={summary.currency} bn={bn} busy={busy}
          back={()=>go("cart")} refresh={viewCustomer} buy={buyAgain}
          offers={id=>run(async()=>{
            if(!shift || !state?.pricing || api.disconnected) return;
            const matching=(await api.bundles(shift.id)).filter(o=>o.id===id);
            if(!matching.length) throw Error(t("Refresh current offers.","অফার হালনাগাদ করুন।"));
            setOffers(matching);go("offers");
          })}/>}
        {page === "customers" ? (
          <>
            <Field
              label={t("Customer name or phone", "নাম বা ফোন")}
              value={name}
              onChangeText={setName}
              returnKeyType="search"
              onSubmitEditing={() =>
                run(async () => setCustomers(await api.customers(name)))
              }
            />
            {button(t("Search", "খুঁজুন"), () =>
              run(async () => setCustomers(await api.customers(name))),
            )}
            {button(
              t("Walk-in", "সাধারণ ক্রেতা"),
              () => {
                setQuote(undefined);
                chooseBuyer(null);
                go("cart");
              },
              true,
            )}
            {customers.map((c) => (
              <Button
                key={c.id}
                title={c.name + " · " + (c.suffix || "#" + c.id)}
                quiet
                onPress={() => {
                  setQuote(undefined);
                  chooseBuyer(c);
                  go("cart");
                }}
              />
            ))}
            {button(t("Cancel", "বাতিল"), () => go("cart"), true)}
          </>
        ) : null}

        {page==="cash" && quote && state?.deskTools && !api.disconnected
          ? button(t("Customer display","ক্রেতার ডিসপ্লে"),()=>go("desk"),true):null}
        {page === "cash" && quote ? (
          <>
            <Text style={ui.heading}>
              {t("Review payment", "পেমেন্ট যাচাই")} ·{" "}
              {customer?.name ?? t("Walk-in", "সাধারণ ক্রেতা")}
            </Text>
            <View style={ui.card}>
              {rows.map((r) => (
                <Text style={ui.detail} key={r.variantId + ":" + r.unit.id}>
                  {r.name} × {r.quantity} {r.unit.label}
                  {hasTracking(r) ? " · "+trackingLabel(r) : ""}
                  {r.priceOverride ? " · "+money(r.priceOverride.unitPrice)+" / "+r.unit.label : ""}
                </Text>
              ))}
              {quote.subtotal != null ? (
                <Text style={ui.label}>{t("Subtotal", "উপমোট")} {money(quote.subtotal)}</Text>
              ) : null}
              {quote.itemDiscount ? <Text style={ui.detail}>{t("Line discounts","পণ্যের ছাড়")} −{money(quote.itemDiscount)}</Text>:null}
              {quote.cartDiscount ? <Text style={ui.detail}>{t("Basket discount","ঝুড়ির ছাড়")} −{money(quote.cartDiscount)}</Text>:null}
              {quote.promotions?.map(p=><Text key={p.id} style={ui.detail}>{p.name} · −{money(p.amount)}</Text>)}
              {quote.coupon && <Text style={ui.detail}>{quote.coupon.code} · −{money(quote.coupon.discountAmount)}</Text>}
              {quote.nearMisses?.slice(0,3).map(p=><Text key={p.name} style={ui.detail}>{p.name} · {p.reason}</Text>)}
              {quote.discount != null && quote.discount > 0 ? (
                <Text style={ui.label}>{t("Discount", "ছাড়")} −{money(quote.discount)}</Text>
              ) : null}
              <Text style={ui.label}>
                {t("VAT", "ভ্যাট")} {money(quote.vat)}
              </Text>
              {quote.charges?.map((c,i)=><Text key={i} style={ui.label}>{c.label} · {money(c.amount)}</Text>)}
              {quote.deliveryFee!=null && extras.delivery && <>
                <Text style={ui.label}>{t("Delivery","ডেলিভারি")} · {money(quote.deliveryFee)}</Text>
                <Text style={ui.detail}>{extras.delivery.name} · {extras.delivery.phone} · {extras.delivery.address}</Text>
              </>}
              <Text style={ui.title}>
                {t("Total", "মোট")} · {summary.currency} {money(quote.total)}
              </Text>
            </View>
            {(!(hasExtras || specialLines || tracked) || state?.advanced) && state?.trade &&
              (!tracked || !rows.some(r=>r.priceOverride) || state.priceOverride)
              ? button(
                  quote.reviewRequired ? t("Continue to manager review", "ম্যানেজারের যাচাইয়ে যান") :
                  extras.delivery ? t("More payments","অন্যান্য পেমেন্ট") : t("More payments and exchange", "অন্যান্য পেমেন্ট ও বদল"),
                  () => go("trade"),
                )
              : null}
            {quote.reviewRequired ? <Text style={ui.error}>{t(
              "Manager review required. Check prices before accepting payment.",
              "ম্যানেজারের অনুমোদন আবশ্যক। পেমেন্টের আগে দাম যাচাই করুন।",
            )}</Text> : <>
            <View style={[ui.row, { justifyContent: "space-between" }]}>
              <Text style={ui.label}>{t("Cash received", "নগদ গ্রহণ")}</Text>
              {button(
                t("Exact cash", "সমপরিমাণ"),
                () => setValue(money(quote.total)),
                true,
              )}
            </View>
            <Pad value={value} setValue={setValue} />
            <Text style={ui.heading}>
              {change < 0 ? t("Remaining", "বাকি") : t("Change", "ফেরত")} ·{" "}
              {money(Math.abs(change) / 100)}
            </Text>
            {button(
              t("Confirm cash payment", "নগদ পেমেন্ট নিশ্চিত করুন"),
              () =>
                run(async () => {
                  confirmed(await api.charge(quote, amount(value)));
                }),
              false,
              change < 0 || !value,
            )}
            </>}
            {button(t("Edit basket", "ঝুড়ি পরিবর্তন"), () => go("cart"), true)}
          </>
        ) : null}
        {page === "receipts" ? (
          <>
            <Text style={ui.heading}>{t("Recent cash receipts", "সাম্প্রতিক নগদ রসিদ")}</Text>
            <Text style={ui.detail}>
              {t("Your last 20 connected cash payments on this register.", "এই রেজিস্টারে আপনার শেষ ২০টি অনলাইন নগদ পেমেন্ট।")}
            </Text>
            {button(t("Return to register", "রেজিস্টারে ফিরুন"), () => go(shift ? "sell" : "start"), true)}
            {recent.map((r) => (
              <Button key={r.key} quiet
                title={r.invoice + " · " + r.currency + " " + money(r.total) + "\n" + new Date(r.date).toLocaleString()}
                onPress={() => { setReceipt(r); go("receipt"); }} />
            ))}
          </>
        ) : null}
        {page === "receipt" && receipt ? (
          <>
            <Text style={ui.title}>{t("Paid receipt", "পরিশোধিত রসিদ")}</Text>
            <View style={ui.card}>
              <Text selectable style={ui.heading}>
                {receiptText(receipt, bn)}
              </Text>
            </View>
            {recent.length ? button(t("Back to receipts", "রসিদ তালিকায় ফিরুন"), () => go("receipts"), true) : null}
            {button(t("Share receipt", "রসিদ শেয়ার"), () =>
              run(async () => {
                await Share.share({ message: receiptText(receipt, bn) });
              }),
            )}
            {button(
              t("Return to register", "রেজিস্টারে ফিরুন"),
              () => run(load),
              true,
            )}
          </>
        ) : null}
        {page === "close" && shift ? (
          <>
            <Text style={ui.title}>{t("Close shift", "শিফট বন্ধ")}</Text>
            <Text style={ui.label}>{shift.registerName}</Text>
            {closingBlocked ? button(t("Check pending activity","অসমাপ্ত কাজ দেখুন"),()=>run(load),true) :
              <ShiftCount bn={bn} busy={busy} shift={shift} currency={summary.currency}
                enabled={!!state?.denominationCounts} values={state?.denominationValues}
                submit={(total,counts,notes)=>run(async()=>{
                  const current=await api.current();
                  if(!current.shift || current.shift.id!==shift.id || current.shift.closeWindow!==shift.closeWindow)
                    throw Error(t("The shift was changed or reopened. Reload and recount.","শিফট পরিবর্তিত বা আবার খোলা হয়েছে। রেজিস্টার পুনরায় খুলে গুনুন।"));
                  setState(current);
                  if(current.blockers?.offline || current.blockers?.payments) return;
                  if(current.shift.expectedCash!==shift.expectedCash || !!current.shift.blindCount!==!!shift.blindCount)
                    throw Error(t("The shift changed. Review the count again.","শিফট পরিবর্তিত হয়েছে। আবার গণনা যাচাই করুন।"));
                  setClosed(await api.close(shift.id,total,counts,notes,shift.closeWindow));
                  go("closed");
                })}/>}
            {back}
          </>
        ) : null}
        {page === "closed" && closed ? (
          <>
            <Text style={ui.title}>{t("Shift closed", "শিফট বন্ধ হয়েছে")}</Text>
            <View style={ui.card}>
              <Text style={ui.heading}>
                {t("Counted", "গণনা")} · {money(closed.countedCash ?? 0)}
              </Text>
              {closed.difference != null ? (
                <Text style={ui.heading}>
                  {t("Difference", "পার্থক্য")} · {money(closed.difference)}
                </Text>
              ) : null}
            </View>
            {button(t("Refresh totals", "হিসাব হালনাগাদ"), refresh)}
            {button(t("Sign out", "সাইন আউট"), onLeave, true)}
          </>
        ) : null}
      </ScrollView>
      {page === "sell" && !wide ? (
        <View style={{ padding: 12, backgroundColor: "white" }}>
          {button(
            t("Review basket", "ঝুড়ি দেখুন") +
              " · " +
              rows.reduce((sum, r) => sum + r.quantity, 0),
            () => go("cart"),
            false,
            !rows.length,
          )}
        </View>
      ) : null}
    </View>
  );
}
