import { StockRefresh } from "../RegisterRecovery";
import { Text, View } from "react-native";
import { adjust, scannedUnit, addScanned, canAdd } from "../../platform/cash";
import { ui, Button, Field } from "../ui";
import type { ScanView } from "./view";
import { hardwareNotice } from "./hardwareNotice";

export function Catalog({ model, button, scannerPanel }: ScanView) {
  const {
    api, summary, bn, t, busy, items, setItems, more, text, setText, last, stockChecked, search,
    setState, rows, setRows, pick, setQuick, setQuote, scanning, shift, go, run, showQuick,
    money,
  } = model;
  return (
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
      {!scanning && items.map((v) => v.scan && text !== last.current.q ? null : (
        <View key={v.id} style={ui.card}>
          <Text style={ui.heading}>{v.name}</Text>
          {v.scan && (
            <Text style={ui.detail}>
              {t("Check against the label", "লেবেলের সাথে মিলিয়ে নিন")} · {last.current.q}
            </Text>
          )}
          <Text style={ui.detail}>
            {v.sku || v.barcode || "#" + v.id} · {summary.currency}{" "}
            {money(v.price)} / {v.unit}
          </Text>
          {summary.inventory && v.onHand != null ? (
            <Text style={ui.label}>
              {t("On hand", "মজুত")} · {v.onHand} {v.unit}
            </Text>
          ) : null}
          {!api.disconnected && model.state?.hardware?.label && v.barcode && !v.scan?.unitId && !v.scan?.weighted &&
            button(t("Print 1 Windows label · 50 × 38 mm", "উইন্ডোজে ১টি লেবেল প্রিন্ট · ৫০ × ৩৮ মিমি") + " · " + v.barcode,
              () => run(() => hardwareNotice(bn, v.name, api.hardware.label(v))), true)}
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
}
