import { CashReceipts } from "./receipts/CashReceipts";
import type { BasketMenu } from "@ezpos/pos-core";
import { ShiftCount } from "./ShiftCount";
import { PendingSummary } from "./RegisterRecovery";
import { UpdateNotice } from "./UpdateNotice";
import { ActivityIndicator, Alert, ScrollView, Text, View } from "react-native";
import { ProductCamera } from "./register/ProductCamera";
import { CameraView } from "expo-camera";
import { basketQuantity, hasTracking } from "../platform/cash";
import { ui, Button, Field, teal } from "./ui";
import { Office } from "./Office";
import { Stock } from "./Stock";
import { Trade } from "./Trade";
import { RegisterActions } from "./RegisterActions";
import { PhoneScanner } from "./PhoneScanner";
import { OverviewPanel } from "./Overview";
import { RegisterDesk } from "./RegisterDesk";
import { Catalog } from "./register/Catalog";
import { KeyboardScanner } from "./register/KeyboardScanner";
import { Cart } from "./register/Cart";
import { CustomerPages } from "./register/CustomerPages";
import { CashReview } from "./register/CashReview";
import { RegisterRecoveryPages } from "./register/RegisterRecoveryPages";
import { BasketPages } from "./register/BasketPages";
import { useRegister, type RegisterProps } from "./register/useRegister";

export default function Register(props: RegisterProps) {
  const model = useRegister(props);
  const {
    api, summary, bn, changeLanguage, refresh, onLeave, permissionDialog, t, wide, scroll, lock,
    busy, error, setError, page, counter, slots, activity, setText, setStockChecked, search,
    draft, setDraft, draftShift, draftStatus, outstanding, state, setState, drawer, setDrawer,
    value, setValue, rows, setRows, pricing, setOffers, extras, hasExtras, setBasketMenu,
    tracked, editing, recent, setRecent, customer, setCustomer, setCustomers, setName, quote,
    setQuote, receipt, setReceipt, closed, setClosed, history, camera, scanning, shift,
    closingBlocked, stop, go, run, load, scan, finishEdit, money,
  } = model;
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
  const scannerPanel = (onRead: (value: string) => Promise<void>) => {
    const fail = () => {
      stop();
      setError(t("Use search instead.", "নাম দিয়ে খুঁজুন।"));
    };
    const receive = (data: string) => {
      if (!camera.current || lock.current) return;
      stop();
      void run(() => onRead(data));
    };
    return scanning ? (
      <>
        {page === "tracking" ? (
          <CameraView
            style={{ height: 210 }}
            onMountError={fail}
            barcodeScannerSettings={{
              barcodeTypes: [
                "ean13", "ean8", "upc_a", "upc_e", "code128",
                "code39", "itf14", "qr", "datamatrix",
              ],
            }}
            onBarcodeScanned={({ data }) => receive(data)}
          />
        ) : (
          <ProductCamera bn={bn} enabled={!busy} onCancel={stop} onError={fail} onRead={receive} />
        )}
        {page === "tracking" && button(t("Cancel scan", "স্ক্যান বন্ধ"), stop, true)}
      </>
    ) : (
      <>
        {button(t("Scan barcode", "বারকোড স্ক্যান"), () => run(scan), true)}
        <KeyboardScanner bn={bn} busy={busy} target={page === "tracking" ? "tracking" : "product"}
          onRead={code => void run(() => onRead(code))}
        />
      </>
    );
  };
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
  const chooseCustomer = api.canChooseCustomer ? button(
    customer?.name ?? t("Walk-in · choose customer", "সাধারণ ক্রেতা · গ্রাহক বাছুন"),
    () => run(async () => {
      setName("");
      setCustomers(await api.customers(""));
      go("customers");
    }), true,
  ) : null;
  const catalog = <Catalog model={model} button={button} scannerPanel={scannerPanel} />;
  const cart = <Cart model={model} button={button} back={back} chooseCustomer={chooseCustomer} basketTools={basketTools} offerButton={offerButton} />;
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
        <UpdateNotice bn={bn} idle={!busy && !error && page==="start" && !draft && !rows.length &&
          !outstanding && !closingBlocked && !scanning && draftStatus!=="failed"}
          clear={()=>api.updateClear(state)} />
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
        <BasketPages model={model} button={button} scannerPanel={scannerPanel} chooseCustomer={chooseCustomer} />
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
        <RegisterRecoveryPages model={model} button={button} />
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
        <CustomerPages model={model} button={button} />
        <CashReview model={model} button={button} />
        {(page === "receipts" || (page === "receipt" && receipt)) && (
          <CashReceipts bn={bn} busy={busy} recent={recent} readRecent={api.recent} receipt={page === "receipt" ? receipt! : undefined}
            bridge={!api.disconnected && state?.hardware?.receipt ? api.hardware.receipt : undefined}
            open={r => { setReceipt(r); go("receipt"); }} list={() => go("receipts")}
            back={page === "receipts" ? () => go(shift ? "sell" : "start") : () => run(load)}
            run={run}/>
        )}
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
